import {
    AbortMultipartUploadCommand,
    CompleteMultipartUploadCommand,
    CreateMultipartUploadCommand,
    DeleteObjectCommand,
    HeadObjectCommand,
    ListMultipartUploadsCommand,
    type ListMultipartUploadsCommandOutput,
    ListPartsCommand,
    type ListPartsCommandOutput,
    S3Client,
    UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export type UploadedPart = { partNumber: number; etag: string; size: number };

type CreateOptions = { type: string; contentDisposition: string };

// S3 multipart uploads, which the browser fills with presigned part URLs
// (ADR 0012). Bun's S3Client can't start, presign or complete these, so
// this side uses the AWS SDK. The routes only talk to this, so tests can
// use the in-memory version.
export type MultipartStore = {
    // Returns S3's upload id.
    create(key: string, opts: CreateOptions): Promise<string>;
    // A PUT URL for one part, signed for exactly `contentLength` bytes.
    presignPart(
        key: string,
        uploadId: string,
        partNumber: number,
        contentLength: number,
        expiresIn: number,
    ): Promise<string>;
    // The parts S3 holds, by part number. null when S3 no longer knows the
    // upload (completed or aborted).
    listParts(key: string, uploadId: string): Promise<UploadedPart[] | null>;
    complete(
        key: string,
        uploadId: string,
        parts: UploadedPart[],
    ): Promise<void>;
    // Aborting an upload S3 no longer knows is not an error.
    abort(key: string, uploadId: string): Promise<void>;
    // The stored object's size, or null if there is none.
    size(key: string): Promise<number | null>;
    remove(key: string): Promise<void>;
    // Aborts every in-progress upload whose key starts with `prefix`, even
    // ones no row knows about (erasure). How many were aborted.
    abortAllUnder(prefix: string): Promise<number>;
};

const notFound = (error: unknown) => {
    const name = (error as { name?: string })?.name;
    const status = (error as { $metadata?: { httpStatusCode?: number } })
        ?.$metadata?.httpStatusCode;
    return name === "NoSuchUpload" || name === "NotFound" || status === 404;
};

// `presignClient` signs part URLs for the address browsers use, like the
// download links (S3_PUBLIC_ENDPOINT). Signing is local.
export function createS3Multipart({
    client,
    presignClient = client,
    bucket,
}: {
    client: S3Client;
    presignClient?: S3Client;
    bucket: string;
}): MultipartStore {
    return {
        async create(key, opts) {
            const out = await client.send(
                new CreateMultipartUploadCommand({
                    Bucket: bucket,
                    Key: key,
                    ContentType: opts.type,
                    ContentDisposition: opts.contentDisposition,
                }),
            );
            if (!out.UploadId) throw new Error("S3 returned no upload id");
            return out.UploadId;
        },
        async presignPart(key, uploadId, partNumber, contentLength, expiresIn) {
            return getSignedUrl(
                presignClient,
                new UploadPartCommand({
                    Bucket: bucket,
                    Key: key,
                    UploadId: uploadId,
                    PartNumber: partNumber,
                    ContentLength: contentLength,
                }),
                // Signed, so S3 refuses a part of any other size.
                { expiresIn, signableHeaders: new Set(["content-length"]) },
            );
        },
        async listParts(key, uploadId) {
            const parts: UploadedPart[] = [];
            let marker: string | undefined;
            try {
                do {
                    const page: ListPartsCommandOutput = await client.send(
                        new ListPartsCommand({
                            Bucket: bucket,
                            Key: key,
                            UploadId: uploadId,
                            PartNumberMarker: marker,
                        }),
                    );
                    for (const part of page.Parts ?? []) {
                        if (part.PartNumber && part.ETag) {
                            parts.push({
                                partNumber: part.PartNumber,
                                etag: part.ETag,
                                size: part.Size ?? 0,
                            });
                        }
                    }
                    marker = page.IsTruncated
                        ? page.NextPartNumberMarker
                        : undefined;
                } while (marker);
            } catch (error) {
                if (notFound(error)) return null;
                throw error;
            }
            return parts.sort((a, b) => a.partNumber - b.partNumber);
        },
        async complete(key, uploadId, parts) {
            await client.send(
                new CompleteMultipartUploadCommand({
                    Bucket: bucket,
                    Key: key,
                    UploadId: uploadId,
                    MultipartUpload: {
                        Parts: parts.map((part) => ({
                            PartNumber: part.partNumber,
                            ETag: part.etag,
                        })),
                    },
                }),
            );
        },
        async abort(key, uploadId) {
            try {
                await client.send(
                    new AbortMultipartUploadCommand({
                        Bucket: bucket,
                        Key: key,
                        UploadId: uploadId,
                    }),
                );
            } catch (error) {
                if (!notFound(error)) throw error;
            }
        },
        async size(key) {
            try {
                const out = await client.send(
                    new HeadObjectCommand({ Bucket: bucket, Key: key }),
                );
                return out.ContentLength ?? 0;
            } catch (error) {
                if (notFound(error)) return null;
                throw error;
            }
        },
        async remove(key) {
            await client.send(
                new DeleteObjectCommand({ Bucket: bucket, Key: key }),
            );
        },
        async abortAllUnder(prefix) {
            let count = 0;
            let keyMarker: string | undefined;
            let uploadIdMarker: string | undefined;
            do {
                const page: ListMultipartUploadsCommandOutput =
                    await client.send(
                        new ListMultipartUploadsCommand({
                            Bucket: bucket,
                            Prefix: prefix,
                            KeyMarker: keyMarker,
                            UploadIdMarker: uploadIdMarker,
                        }),
                    );
                for (const upload of page.Uploads ?? []) {
                    if (!upload.Key || !upload.UploadId) continue;
                    await this.abort(upload.Key, upload.UploadId);
                    count++;
                }
                keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
                uploadIdMarker = page.IsTruncated
                    ? page.NextUploadIdMarker
                    : undefined;
            } while (keyMarker);
            return count;
        },
    };
}

// Same variable names as Bun's S3Client (S3_* or AWS_*), so one .env
// configures both clients.
export function multipartFromEnv(): MultipartStore {
    const env = process.env;
    const bucket = env.S3_BUCKET ?? env.AWS_BUCKET;
    if (!bucket) throw new Error("S3_BUCKET is not set.");
    const accessKeyId = env.S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID;
    const secretAccessKey =
        env.S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY;
    const endpoint = env.S3_ENDPOINT ?? env.AWS_ENDPOINT;
    const make = (url: string | undefined) =>
        new S3Client({
            region: env.S3_REGION ?? env.AWS_REGION ?? "us-east-1",
            ...(url ? { endpoint: url, forcePathStyle: true } : {}),
            ...(accessKeyId && secretAccessKey
                ? { credentials: { accessKeyId, secretAccessKey } }
                : {}),
        });
    const client = make(endpoint);
    const publicEndpoint = env.S3_PUBLIC_ENDPOINT;
    return createS3Multipart({
        client,
        presignClient: publicEndpoint ? make(publicEndpoint) : client,
        bucket,
    });
}

type MemoryUpload = {
    key: string;
    opts: CreateOptions;
    parts: Map<number, Uint8Array>;
    // Content length each presigned part was signed for.
    signed: Map<number, number>;
};

// Same contract in memory, for tests. `putPart` stands in for the browser's
// PUT to a presigned URL and enforces the signed length like S3 does.
export function createMemoryMultipart() {
    const uploads = new Map<string, MemoryUpload>();
    const objects = new Map<
        string,
        { data: Uint8Array; opts: CreateOptions }
    >();
    let next = 0;
    const etagOf = (data: Uint8Array) =>
        `"${new Bun.CryptoHasher("md5").update(data).digest("hex")}"`;
    const store: MultipartStore & {
        uploads: typeof uploads;
        objects: typeof objects;
        putPart(uploadId: string, partNumber: number, data: Uint8Array): string;
    } = {
        uploads,
        objects,
        putPart(uploadId, partNumber, data) {
            const upload = uploads.get(uploadId);
            if (!upload) throw new Error("NoSuchUpload");
            if (upload.signed.get(partNumber) !== data.byteLength) {
                throw new Error("SignatureDoesNotMatch");
            }
            upload.parts.set(partNumber, data);
            return etagOf(data);
        },
        async create(key, opts) {
            const id = `upload-${++next}`;
            uploads.set(id, {
                key,
                opts,
                parts: new Map(),
                signed: new Map(),
            });
            return id;
        },
        async presignPart(key, uploadId, partNumber, contentLength, expiresIn) {
            const upload = uploads.get(uploadId);
            if (!upload || upload.key !== key) throw new Error("NoSuchUpload");
            upload.signed.set(partNumber, contentLength);
            return `memory://${key}?uploadId=${uploadId}&partNumber=${partNumber}&expiresIn=${expiresIn}`;
        },
        async listParts(key, uploadId) {
            const upload = uploads.get(uploadId);
            if (!upload || upload.key !== key) return null;
            return [...upload.parts]
                .map(([partNumber, data]) => ({
                    partNumber,
                    etag: etagOf(data),
                    size: data.byteLength,
                }))
                .sort((a, b) => a.partNumber - b.partNumber);
        },
        async complete(key, uploadId, parts) {
            const upload = uploads.get(uploadId);
            if (!upload || upload.key !== key) throw new Error("NoSuchUpload");
            const chunks = parts.map((part) => {
                const data = upload.parts.get(part.partNumber);
                if (!data || etagOf(data) !== part.etag) {
                    throw new Error("InvalidPart");
                }
                return data;
            });
            const data = new Uint8Array(
                chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0),
            );
            let offset = 0;
            for (const chunk of chunks) {
                data.set(chunk, offset);
                offset += chunk.byteLength;
            }
            objects.set(key, { data, opts: upload.opts });
            uploads.delete(uploadId);
        },
        async abort(_key, uploadId) {
            uploads.delete(uploadId);
        },
        async size(key) {
            return objects.get(key)?.data.byteLength ?? null;
        },
        async remove(key) {
            objects.delete(key);
        },
        async abortAllUnder(prefix) {
            let count = 0;
            for (const [id, upload] of uploads) {
                if (upload.key.startsWith(prefix) && uploads.delete(id)) {
                    count++;
                }
            }
            return count;
        },
    };
    return store;
}
