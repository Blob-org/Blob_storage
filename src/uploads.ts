import type {
    CreateUploadResult,
    FileRecord,
    MetadataStore,
    UploadRecord,
    UploadStore,
} from "./metadata";
import type { MultipartStore } from "./multipart";
import type { RequestContext } from "./requestLog";
import { fileKey } from "./storage";

// Direct-to-S3 multipart uploads (ADR 0012). The browser sends the bytes to
// S3 with presigned part URLs; these handlers only start, sign, list,
// complete and abort, so no file byte passes through this service.

const MiB = 1024 * 1024;
const MIN_PART_SIZE = 16 * MiB;
// S3's own limit.
const MAX_PARTS = 10_000;
const MAX_PRESIGN_PER_CALL = 100;

const sha256Pattern = /^[0-9a-f]{64}$/;
const typePattern = /^[\w.+-]+\/[\w.+-]+$/;
const idPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type UploadLimits = {
    // Files at or under this go through POST /upload instead.
    maxUploadBytes: number;
    maxMultipartBytes: number;
    maxOpenUploads: number;
    // Total bytes one user may store, open uploads included.
    maxUserBytes: number;
    // Seconds.
    partUrlTtl: number;
    uploadTtl: number;
    // Only for tests: S3 itself needs parts of at least 5 MiB.
    minPartSize?: number;
};

// 16 MiB, or more when 16 MiB parts would need over 10,000 of them; whole
// MiB so every part but the last has the same size.
export function partSizeFor(size: number, minPartSize = MIN_PART_SIZE) {
    if (size <= minPartSize * MAX_PARTS) return minPartSize;
    return Math.ceil(size / MAX_PARTS / MiB) * MiB;
}

// 413 with how much is used, so the client can say so.
export function quotaExceeded(usedBytes: number, maxUserBytes: number) {
    return Response.json(
        {
            error: "Storage quota exceeded",
            code: "quota_exceeded",
            usedBytes,
            maxUserBytes,
        },
        { status: 413 },
    );
}

export function contentDisposition(name: string) {
    // Makes the presigned link download under the real name.
    return `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
}

type Ctx = RequestContext & { userId: string };

const json = (body: unknown, status = 200) => Response.json(body, { status });

const publicUpload = (u: UploadRecord) => ({
    id: u.id,
    fileId: u.fileId,
    name: u.name,
    size: u.size,
    type: u.type,
    sha256: u.sha256,
    partSize: u.partSize,
    partCount: u.partCount,
    createdAt: u.createdAt,
    expiresAt: u.expiresAt,
});

const expired = (u: UploadRecord) =>
    u.status === "expired" ||
    (u.status === "open" && u.expiresAt <= new Date().toISOString());

// Bytes in part `n` (1-based): all full except possibly the last.
const partLength = (u: UploadRecord, n: number) =>
    n < u.partCount ? u.partSize : u.size - u.partSize * (u.partCount - 1);

async function readJson(
    request: Request,
): Promise<Record<string, unknown> | null> {
    const body = await request.json().catch(() => null);
    return body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
}

export function createUploadHandlers({
    metadata,
    multipart,
    limits,
    unavailable,
}: {
    metadata: MetadataStore & UploadStore;
    multipart: MultipartStore;
    limits: UploadLimits;
    unavailable: (ctx: Ctx, operation: string, error: unknown) => Response;
}) {
    const notFound = () => json({ error: "Not found" }, 404);
    const gone = () => json({ error: "Upload expired or aborted" }, 410);

    async function initiate(request: Request, ctx: Ctx) {
        const { userId } = ctx;
        const body = await readJson(request);
        const reject = (
            reason: string,
            error: string,
            status = 400,
            code?: string,
        ) => {
            ctx.log.warn("upload rejected", { reason, userId });
            return json(code ? { error, code } : { error }, status);
        };
        const tooManyUploads = () =>
            reject(
                "too many open uploads",
                `At most ${limits.maxOpenUploads} uploads can be open at once`,
                429,
                "too_many_uploads",
            );
        const overQuota = (used: number) => {
            ctx.log.warn("upload rejected", {
                reason: "quota exceeded",
                size: fileSize,
                usedBytes: used,
                userId,
            });
            return quotaExceeded(used, limits.maxUserBytes);
        };
        if (!body) return reject("bad body", "Expected a JSON object");

        const { name, size, type, sha256 } = body;
        if (typeof name !== "string" || name.length < 1 || name.length > 255) {
            return reject("bad name", "'name' must be 1 to 255 characters");
        }
        if (!Number.isSafeInteger(size) || (size as number) < 1) {
            return reject("bad size", "'size' must be a positive integer");
        }
        if (typeof sha256 !== "string" || !sha256Pattern.test(sha256)) {
            return reject("bad sha256", "'sha256' must be 64 hex characters");
        }
        const fileSize = size as number;
        if (fileSize <= limits.maxUploadBytes) {
            // The client's cutoff is stale: it learns the real one here.
            ctx.log.info("upload redirected to form POST", { userId });
            return json(
                {
                    error: "Use POST /upload for files this small",
                    maxUploadBytes: limits.maxUploadBytes,
                },
                400,
            );
        }
        if (fileSize > limits.maxMultipartBytes) {
            ctx.log.warn("upload rejected", {
                reason: "too large",
                size: fileSize,
                userId,
            });
            return json(
                {
                    error: `File is larger than ${limits.maxMultipartBytes} bytes`,
                    maxMultipartBytes: limits.maxMultipartBytes,
                },
                413,
            );
        }
        const mime =
            typeof type === "string" && typePattern.test(type)
                ? type
                : "application/octet-stream";

        let open: UploadRecord[];
        let used: number;
        try {
            open = await metadata.listOpenUploads(userId);
            used = await metadata.usedBytes(userId);
        } catch (error) {
            return unavailable(ctx, "list uploads", error);
        }
        if (open.length >= limits.maxOpenUploads) {
            return tooManyUploads();
        }
        // Checked again atomically when the row is inserted; this one
        // saves starting an S3 upload that would be refused.
        if (used + fileSize > limits.maxUserBytes) {
            return overQuota(used);
        }

        const fileId = crypto.randomUUID();
        const key = fileKey(userId, fileId);
        let s3UploadId: string;
        try {
            s3UploadId = await multipart.create(key, {
                type: mime,
                contentDisposition: contentDisposition(name),
            });
        } catch (error) {
            return unavailable(ctx, "create upload", error);
        }

        const partSize = partSizeFor(fileSize, limits.minPartSize);
        const now = Date.now();
        const upload: UploadRecord = {
            id: crypto.randomUUID(),
            fileId,
            ownerId: userId,
            s3UploadId,
            name,
            size: fileSize,
            type: mime,
            sha256,
            partSize,
            partCount: Math.ceil(fileSize / partSize),
            status: "open",
            createdAt: new Date(now).toISOString(),
            expiresAt: new Date(now + limits.uploadTtl * 1000).toISOString(),
        };
        let created: CreateUploadResult;
        try {
            created = await metadata.createUpload(upload, {
                maxOpen: limits.maxOpenUploads,
                maxBytes: limits.maxUserBytes,
            });
        } catch (error) {
            await multipart.abort(key, s3UploadId).catch(() => {});
            return unavailable(ctx, "insert upload", error);
        }
        if (created !== "created") {
            // Another request took the last slot or the last bytes since
            // the checks above.
            await multipart.abort(key, s3UploadId).catch(() => {});
            if (created === "too_many_uploads") return tooManyUploads();
            return overQuota(
                await metadata.usedBytes(userId).catch(() => used),
            );
        }
        ctx.log.info("upload started", {
            uploadId: upload.id,
            fileId,
            size: fileSize,
            partCount: upload.partCount,
            userId,
        });
        return json(publicUpload(upload));
    }

    async function list(_request: Request, ctx: Ctx) {
        try {
            const uploads = await metadata.listOpenUploads(ctx.userId);
            return json({ uploads: uploads.map(publicUpload) });
        } catch (error) {
            return unavailable(ctx, "list uploads", error);
        }
    }

    // Looks up an open upload of the caller's, or answers 404 / 410.
    async function openUpload(
        id: string,
        ctx: Ctx,
    ): Promise<UploadRecord | Response> {
        if (!idPattern.test(id)) return notFound();
        let upload: UploadRecord | null;
        try {
            upload = await metadata.getUpload(ctx.userId, id);
        } catch (error) {
            return unavailable(ctx, "get upload", error);
        }
        if (!upload) return notFound();
        if (upload.status !== "open" || expired(upload)) return gone();
        return upload;
    }

    async function presign(request: Request, id: string, ctx: Ctx) {
        const upload = await openUpload(id, ctx);
        if (upload instanceof Response) return upload;
        const body = await readJson(request);
        const numbers = body?.partNumbers;
        if (
            !Array.isArray(numbers) ||
            numbers.length < 1 ||
            numbers.length > MAX_PRESIGN_PER_CALL ||
            new Set(numbers).size !== numbers.length ||
            !numbers.every(
                (n) =>
                    Number.isInteger(n) &&
                    (n as number) >= 1 &&
                    (n as number) <= upload.partCount,
            )
        ) {
            return json(
                {
                    error: `'partNumbers' must be 1 to ${MAX_PRESIGN_PER_CALL} distinct integers from 1 to ${upload.partCount}`,
                },
                400,
            );
        }
        // Never past the upload's own expiry.
        const ttl = Math.max(
            1,
            Math.min(
                limits.partUrlTtl,
                Math.floor((Date.parse(upload.expiresAt) - Date.now()) / 1000),
            ),
        );
        const key = fileKey(upload.ownerId, upload.fileId);
        try {
            const parts = await Promise.all(
                (numbers as number[]).map(async (partNumber) => {
                    const size = partLength(upload, partNumber);
                    return {
                        partNumber,
                        size,
                        url: await multipart.presignPart(
                            key,
                            upload.s3UploadId,
                            partNumber,
                            size,
                            ttl,
                        ),
                    };
                }),
            );
            // The URLs are credentials: log only how many were issued.
            ctx.log.info("part urls issued", {
                uploadId: upload.id,
                count: parts.length,
                userId: ctx.userId,
            });
            return json({
                parts,
                expiresAt: new Date(Date.now() + ttl * 1000).toISOString(),
            });
        } catch (error) {
            return unavailable(ctx, "presign", error);
        }
    }

    async function listParts(_request: Request, id: string, ctx: Ctx) {
        const upload = await openUpload(id, ctx);
        if (upload instanceof Response) return upload;
        try {
            const parts = await multipart.listParts(
                fileKey(upload.ownerId, upload.fileId),
                upload.s3UploadId,
            );
            if (!parts) return gone();
            return json({ parts });
        } catch (error) {
            return unavailable(ctx, "list parts", error);
        }
    }

    async function complete(_request: Request, id: string, ctx: Ctx) {
        const { userId } = ctx;
        if (!idPattern.test(id)) return notFound();
        try {
            return await metadata.lockUpload(userId, id, async (upload, tx) => {
                if (!upload) return notFound();
                // A retry after a lost response: same answer, nothing written.
                if (upload.status === "completed") {
                    const file = await metadata.getFile(userId, upload.fileId);
                    return file ? json(file) : notFound();
                }
                if (upload.status !== "open") return gone();

                const key = fileKey(userId, upload.fileId);
                // The part list comes from S3, not the client.
                const parts = await multipart.listParts(key, upload.s3UploadId);
                // Past expiry, only a retry whose parts S3 already joined
                // may still finish, so its object isn't left without a
                // record.
                if (parts && expired(upload)) return gone();
                if (parts) {
                    const have = new Set(parts.map((p) => p.partNumber));
                    const missing: number[] = [];
                    for (let n = 1; n <= upload.partCount; n++) {
                        if (!have.has(n)) missing.push(n);
                    }
                    if (missing.length > 0) {
                        return json(
                            {
                                error: "Some parts have not been uploaded",
                                missing: missing.slice(0, 100),
                            },
                            409,
                        );
                    }
                    await multipart.complete(
                        key,
                        upload.s3UploadId,
                        parts.filter((p) => p.partNumber <= upload.partCount),
                    );
                }
                // No parts list: S3 already joined them on an earlier try
                // whose transaction failed, or the upload is gone there.
                const size = await multipart.size(key);
                if (size === null) {
                    await tx.setStatus("aborted");
                    return gone();
                }
                if (size !== upload.size) {
                    await multipart.remove(key);
                    await tx.setStatus("aborted");
                    ctx.log.warn("upload rejected", {
                        reason: "size mismatch",
                        uploadId: id,
                        size,
                        userId,
                    });
                    return json(
                        {
                            error: `Uploaded ${size} bytes, expected ${upload.size}`,
                        },
                        422,
                    );
                }
                const record: FileRecord = {
                    id: upload.fileId,
                    ownerId: userId,
                    name: upload.name,
                    size,
                    type: upload.type,
                    sha256: upload.sha256,
                    createdAt: new Date().toISOString(),
                    status: "processing",
                };
                await tx.complete(record, ctx.requestId);
                ctx.log.info("file uploaded", {
                    fileId: record.id,
                    uploadId: id,
                    size,
                    type: record.type,
                    userId,
                });
                return json(record);
            });
        } catch (error) {
            return unavailable(ctx, "complete", error);
        }
    }

    async function abort(_request: Request, id: string, ctx: Ctx) {
        if (!idPattern.test(id)) return notFound();
        try {
            return await metadata.lockUpload(
                ctx.userId,
                id,
                async (upload, tx) => {
                    if (!upload) return notFound();
                    if (upload.status === "completed") {
                        return json(
                            {
                                error: "Upload already completed; delete the file instead",
                            },
                            409,
                        );
                    }
                    if (upload.status === "open") {
                        await multipart.abort(
                            fileKey(upload.ownerId, upload.fileId),
                            upload.s3UploadId,
                        );
                        await tx.setStatus("aborted");
                        ctx.log.info("upload aborted", {
                            uploadId: id,
                            userId: ctx.userId,
                        });
                    }
                    return new Response(null, { status: 204 });
                },
            );
        } catch (error) {
            return unavailable(ctx, "abort", error);
        }
    }

    // For erasure: aborts every open upload of the owner under its lock, so
    // a Complete in flight gets 410, then removes all their upload rows.
    // Last, it aborts whatever S3 still has under the owner's prefix, which
    // catches an upload started while this ran.
    async function eraseUploads(ownerId: string) {
        const open = await metadata.listOpenUploads(ownerId, true);
        for (const { id } of open) {
            await metadata.lockUpload(ownerId, id, async (upload, tx) => {
                if (upload?.status !== "open") return;
                await multipart.abort(
                    fileKey(ownerId, upload.fileId),
                    upload.s3UploadId,
                );
                await tx.setStatus("aborted");
            });
        }
        const rows = await metadata.deleteAllUploads(ownerId);
        await multipart.abortAllUnder(fileKey(ownerId, ""));
        return rows;
    }

    return {
        initiate,
        list,
        presign,
        listParts,
        complete,
        abort,
        eraseUploads,
    };
}
