import { join } from "node:path";
import type { Verify } from "./auth";
import { docsRoutes } from "./docs";
import type { Logger } from "./log";
import type { FileRecord, MetadataStore, UploadStore } from "./metadata";
import type { MultipartStore } from "./multipart";
import { type Handler, logRoute, type RequestContext } from "./requestLog";
import { type FileStore, fileKey } from "./storage";
import {
    contentDisposition,
    createUploadHandlers,
    quotaExceeded,
    type UploadLimits,
} from "./uploads";

// Strict, so a malformed id is a 404 rather than a Postgres uuid error.
const idPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createRoutes({
    rootDir,
    store,
    metadata,
    verify,
    log,
    corsOrigin,
    maxUploadBytes,
    downloadUrlTtl,
    multipart,
    uploadLimits,
}: {
    rootDir: string;
    store: FileStore;
    metadata: MetadataStore & UploadStore;
    multipart: MultipartStore;
    uploadLimits: Omit<UploadLimits, "maxUploadBytes">;
    verify: Verify;
    log: Logger;
    corsOrigin: string;
    maxUploadBytes: number;
    downloadUrlTtl: number;
}) {
    // Bearer tokens aren't sent automatically by the browser, so no
    // credentials (cookies) are needed and no CSRF protection either.
    const corsHeaders = {
        "Access-Control-Allow-Origin": corsOrigin,
        "Access-Control-Allow-Headers":
            "Authorization, Content-Type, X-Request-Id",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Expose-Headers": "X-Request-Id",
        Vary: "Origin",
    };

    function storageUnavailable(
        ctx: RequestContext,
        operation: string,
        error: unknown,
    ) {
        ctx.log.error("storage request failed", {
            operation,
            error: String(error),
        });
        return Response.json({ error: "Storage unavailable" }, { status: 502 });
    }

    const preflight = () =>
        new Response(null, { status: 204, headers: corsHeaders });

    // Bytes go first and the record last, the reverse of an upload. If a
    // step fails the record is still listed, so the user can retry; a
    // record never outlives its bytes unnoticed. The `.json` object is the
    // record format from before Postgres; removing it is a no-op if absent.
    async function removeFile(ownerId: string, id: string) {
        const key = fileKey(ownerId, id);
        await store.remove(key);
        await store.remove(`${key}.json`);
        await metadata.deleteFile(ownerId, id);
    }

    // Runs the handler only for a valid access token, and adds CORS headers
    // to whatever it returns.
    function withAuth<R extends Request>(
        handler: (
            request: R,
            ctx: RequestContext & { userId: string },
        ) => Promise<Response>,
    ): Handler<R> {
        return async (request, ctx) => {
            const auth = await verify(request);
            let response: Response;
            if ("userId" in auth) {
                ctx.userId = auth.userId;
                response = await handler(request, {
                    ...ctx,
                    userId: auth.userId,
                });
            } else {
                if (auth.reason === "key fetch failed") {
                    ctx.log.error("public key fetch failed", {
                        error: auth.error,
                    });
                }
                ctx.log.warn("auth failed", { reason: auth.reason });
                response = Response.json(
                    { error: "Unauthorized" },
                    { status: 401 },
                );
            }
            for (const [name, value] of Object.entries(corsHeaders)) {
                response.headers.set(name, value);
            }
            return response;
        };
    }

    const uploads = createUploadHandlers({
        metadata,
        multipart,
        limits: { ...uploadLimits, maxUploadBytes },
        unavailable: storageUnavailable,
    });

    return {
        "/openapi.json": logRoute(
            log,
            "/openapi.json",
            docsRoutes["/openapi.json"],
        ),
        "/docs": logRoute(log, "/docs", docsRoutes["/docs"]),

        "/styles.css": logRoute(log, "/styles.css", {
            GET: () =>
                new Response(Bun.file(join(rootDir, "styles.css")), {
                    headers: { "Content-Type": "text/css" },
                }),
        }),

        "/upload": logRoute(log, "/upload", {
            OPTIONS: preflight,
            POST: withAuth(async (request: Request, ctx) => {
                const { userId } = ctx;
                const form = await request.formData().catch(() => null);
                if (!form) {
                    ctx.log.warn("upload rejected", {
                        reason: "bad form",
                        userId,
                    });
                    return Response.json(
                        { error: "Missing 'file' field" },
                        { status: 400 },
                    );
                }
                const file = form.get("file");
                if (!(file instanceof File)) {
                    ctx.log.warn("upload rejected", {
                        reason: "missing file",
                        userId,
                    });
                    return Response.json(
                        { error: "Missing 'file' field" },
                        { status: 400 },
                    );
                }

                if (file.size > maxUploadBytes) {
                    ctx.log.warn("upload rejected", {
                        reason: "too large",
                        size: file.size,
                        userId,
                    });
                    return Response.json(
                        {
                            error: `File is larger than ${maxUploadBytes} bytes`,
                        },
                        { status: 413 },
                    );
                }

                // Not atomic with the insert below: parallel small uploads
                // can pass it together, by at most one file each. Multipart
                // uploads, where the large bytes are, are checked atomically.
                let used: number;
                try {
                    used = await metadata.usedBytes(userId);
                } catch (error) {
                    return storageUnavailable(ctx, "usage", error);
                }
                if (used + file.size > uploadLimits.maxUserBytes) {
                    ctx.log.warn("upload rejected", {
                        reason: "quota exceeded",
                        size: file.size,
                        usedBytes: used,
                        userId,
                    });
                    return quotaExceeded(used, uploadLimits.maxUserBytes);
                }

                const bytes = new Uint8Array(await file.arrayBuffer());
                const type = file.type || "application/octet-stream";
                const meta: FileRecord = {
                    id: crypto.randomUUID(),
                    ownerId: userId,
                    name: file.name,
                    size: bytes.byteLength,
                    type,
                    sha256: new Bun.CryptoHasher("sha256")
                        .update(bytes)
                        .digest("hex"),
                    createdAt: new Date().toISOString(),
                    // The checksum consumer settles it (src/consumer).
                    status: "processing",
                };

                const key = fileKey(userId, meta.id);
                try {
                    await store.put(key, bytes, {
                        type,
                        // Makes the presigned link download under the real name.
                        contentDisposition: contentDisposition(meta.name),
                    });
                } catch (error) {
                    return storageUnavailable(ctx, "put", error);
                }
                // Written after the bytes, so a record only exists once its
                // bytes do. The file.uploaded event goes into the outbox in
                // the same transaction; the relay sends it to Kafka.
                try {
                    await metadata.insertFile(meta, ctx.requestId);
                } catch (error) {
                    // Best effort: DELETE /files also sweeps orphaned bytes.
                    await store.remove(key).catch(() => {});
                    return storageUnavailable(ctx, "insert", error);
                }

                ctx.log.info("file uploaded", {
                    fileId: meta.id,
                    size: meta.size,
                    type,
                    userId,
                });
                return Response.json(meta);
            }),
        }),

        "/uploads": logRoute(log, "/uploads", {
            OPTIONS: preflight,
            GET: withAuth(uploads.list),
            POST: withAuth(uploads.initiate),
        }),

        "/uploads/:id": logRoute(log, "/uploads/:id", {
            OPTIONS: preflight,
            DELETE: withAuth((request: Bun.BunRequest<"/uploads/:id">, ctx) =>
                uploads.abort(request, request.params.id, ctx),
            ),
        }),

        "/uploads/:id/parts": logRoute(log, "/uploads/:id/parts", {
            OPTIONS: preflight,
            GET: withAuth(
                (request: Bun.BunRequest<"/uploads/:id/parts">, ctx) =>
                    uploads.listParts(request, request.params.id, ctx),
            ),
            POST: withAuth(
                (request: Bun.BunRequest<"/uploads/:id/parts">, ctx) =>
                    uploads.presign(request, request.params.id, ctx),
            ),
        }),

        "/uploads/:id/complete": logRoute(log, "/uploads/:id/complete", {
            OPTIONS: preflight,
            POST: withAuth(
                (request: Bun.BunRequest<"/uploads/:id/complete">, ctx) =>
                    uploads.complete(request, request.params.id, ctx),
            ),
        }),

        "/files": logRoute(log, "/files", {
            OPTIONS: preflight,
            GET: withAuth(async (_request: Request, ctx) => {
                const { userId } = ctx;
                let files: FileRecord[];
                try {
                    files = await metadata.listFiles(userId);
                } catch (error) {
                    return storageUnavailable(ctx, "list", error);
                }
                ctx.log.debug("files listed", { count: files.length, userId });
                return Response.json({ files });
            }),
            // Erases everything the caller has stored (GDPR right to
            // erasure). auth_service calls this with the user's own token
            // when an account is deleted.
            DELETE: withAuth(async (_request: Request, ctx) => {
                const { userId } = ctx;
                let deleted = 0;
                try {
                    // Open multipart uploads first, so none completes
                    // after the objects below are gone.
                    await uploads.eraseUploads(userId);
                    // Every object under the caller's prefix goes: bytes,
                    // pre-Postgres `.json` records, and orphaned bytes from
                    // an upload whose record was never written, which are
                    // personal data too. Records go last, as for one file.
                    const keys = await store.list(fileKey(userId, ""));
                    for (const key of keys) await store.remove(key);
                    deleted = await metadata.deleteAllFiles(userId);
                } catch (error) {
                    ctx.log.error("erasure incomplete", { deleted, userId });
                    return storageUnavailable(ctx, "delete", error);
                }
                ctx.log.info("all files deleted", { count: deleted, userId });
                return Response.json({ deleted });
            }),
        }),

        "/files/:id": logRoute(log, "/files/:id", {
            OPTIONS: preflight,
            DELETE: withAuth(
                async (request: Bun.BunRequest<"/files/:id">, ctx) => {
                    const { userId } = ctx;
                    const { id } = request.params;
                    // As with downloads, someone else's file is a 404.
                    let meta: FileRecord | null = null;
                    try {
                        if (idPattern.test(id)) {
                            meta = await metadata.getFile(userId, id);
                        }
                        if (meta) await removeFile(userId, id);
                    } catch (error) {
                        return storageUnavailable(ctx, "delete", error);
                    }
                    if (!meta) {
                        ctx.log.info("file not found", { fileId: id, userId });
                        return Response.json(
                            { error: "Not found" },
                            { status: 404 },
                        );
                    }
                    ctx.log.info("file deleted", {
                        fileId: id,
                        size: meta.size,
                        userId,
                    });
                    return new Response(null, { status: 204 });
                },
            ),
        }),

        "/download/:id": logRoute(log, "/download/:id", {
            OPTIONS: preflight,
            GET: withAuth(
                async (request: Bun.BunRequest<"/download/:id">, ctx) => {
                    const { userId } = ctx;
                    const { id } = request.params;
                    // Looking up by owner and id means someone else's file
                    // looks exactly like a missing one.
                    let meta: FileRecord | null = null;
                    if (idPattern.test(id)) {
                        try {
                            meta = await metadata.getFile(userId, id);
                        } catch (error) {
                            return storageUnavailable(ctx, "get", error);
                        }
                    }
                    if (!meta) {
                        ctx.log.info("file not found", { fileId: id, userId });
                        return Response.json(
                            { error: "Not found" },
                            { status: 404 },
                        );
                    }

                    // Its bytes didn't match what was uploaded, so the
                    // link would hand out a corrupt file.
                    if (meta.status === "rejected") {
                        ctx.log.info("download refused", {
                            fileId: id,
                            userId,
                            reason: meta.statusReason,
                        });
                        return Response.json(
                            { error: "File failed verification" },
                            { status: 409 },
                        );
                    }

                    const expiresAt = new Date(
                        Date.now() + downloadUrlTtl * 1000,
                    ).toISOString();
                    // The URL's signature is a credential: log only that
                    // one was issued, never the link itself.
                    ctx.log.info("download link issued", {
                        fileId: id,
                        userId,
                        expiresAt,
                    });
                    return Response.json({
                        url: store.signedUrl(
                            fileKey(userId, id),
                            downloadUrlTtl,
                        ),
                        expiresAt,
                        name: meta.name,
                        size: meta.size,
                        type: meta.type,
                        sha256: meta.sha256,
                    });
                },
            ),
        }),
    };
}
