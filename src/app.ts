import { join } from "node:path";
import { S3Client } from "bun";
import { createRemoteJWKSet } from "jose";
import { createVerifier, type Verify } from "./auth";
import { createLogger, type Logger } from "./log";
import {
    type MetadataStore,
    metadataFromEnv,
    migrate,
    type UploadStore,
} from "./metadata";
import { type MultipartStore, multipartFromEnv } from "./multipart";
import { withRequestLog } from "./requestLog";
import { createRoutes } from "./routes";
import { hasStaticKeys, refreshingS3Clients } from "./s3Credentials";
import { createS3Store, type FileStore } from "./storage";
import { startSweeper } from "./sweeper";

const rootDir = join(import.meta.dir, "..");

// Defaults match auth_service running locally on port 4000.
function verifierFromEnv(): Verify {
    const authUrl = process.env.AUTH_ISSUER ?? "http://localhost:4000";
    const jwksUrl =
        process.env.AUTH_JWKS_URL ?? `${authUrl}/.well-known/jwks.json`;
    return createVerifier({
        keys: createRemoteJWKSet(new URL(jwksUrl)),
        issuer: authUrl,
        audience: process.env.AUTH_AUDIENCE ?? "blob_storage",
    });
}

// S3Client reads S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and
// S3_ENDPOINT (or their AWS_* equivalents) from the environment itself.
// Without an access key (EKS Pod Identity, IRSA, SSO…), credentials come
// from the AWS SDK's default chain and are refreshed before they expire.
// S3_PUBLIC_ENDPOINT, if set, is the address clients use to reach S3.
export async function storeFromEnv(log?: Logger): Promise<FileStore> {
    if (!process.env.S3_BUCKET && !process.env.AWS_BUCKET) {
        throw new Error(
            "S3_BUCKET is not set. Add the S3_* variables to .env (see README).",
        );
    }
    const publicEndpoint = process.env.S3_PUBLIC_ENDPOINT;
    if (!hasStaticKeys(process.env)) {
        const { clients } = await refreshingS3Clients({ publicEndpoint, log });
        return createS3Store(clients);
    }
    return createS3Store(
        new S3Client(),
        publicEndpoint ? new S3Client({ endpoint: publicEndpoint }) : undefined,
    );
}

const numberFromEnv = (name: string, fallback: number) =>
    Number(process.env[name]) || fallback;

export function startServer({
    port = 3000,
    store,
    metadata = metadataFromEnv().metadata,
    verify = verifierFromEnv(),
    corsOrigin = process.env.CORS_ORIGIN ?? "http://localhost:5173",
    maxUploadBytes = numberFromEnv("MAX_UPLOAD_BYTES", 25 * 1024 * 1024),
    downloadUrlTtl = numberFromEnv("DOWNLOAD_URL_TTL", 300),
    multipart = multipartFromEnv(),
    maxMultipartBytes = numberFromEnv("MAX_MULTIPART_BYTES", 5 * 1024 ** 3),
    maxOpenUploads = numberFromEnv("MAX_OPEN_UPLOADS", 5),
    maxUserBytes = numberFromEnv("MAX_USER_BYTES", 10 * 1024 ** 3),
    partUrlTtl = numberFromEnv("PART_URL_TTL", 15 * 60),
    uploadTtl = numberFromEnv("UPLOAD_TTL", 24 * 60 * 60),
    minPartSize,
    log = createLogger({ service: "blob" }),
}: {
    port?: number;
    store: FileStore;
    metadata?: MetadataStore & UploadStore;
    verify?: Verify;
    corsOrigin?: string;
    maxUploadBytes?: number;
    downloadUrlTtl?: number;
    multipart?: MultipartStore;
    maxMultipartBytes?: number;
    maxOpenUploads?: number;
    maxUserBytes?: number;
    partUrlTtl?: number;
    uploadTtl?: number;
    minPartSize?: number;
    log?: Logger;
}) {
    return Bun.serve({
        port,
        // Room for the multipart envelope around a max-size file.
        maxRequestBodySize: maxUploadBytes + 1024 * 1024,
        routes: createRoutes({
            rootDir,
            store,
            metadata,
            verify,
            log,
            corsOrigin,
            maxUploadBytes,
            downloadUrlTtl,
            multipart,
            uploadLimits: {
                maxMultipartBytes,
                maxOpenUploads,
                maxUserBytes,
                partUrlTtl,
                uploadTtl,
                minPartSize,
            },
        }),

        // Everything else gets the upload page.
        fetch: withRequestLog(
            log,
            "*",
            () =>
                new Response(Bun.file(join(rootDir, "index.html")), {
                    headers: { "Content-Type": "text/html" },
                }),
        ),

        development: {
            hmr: true,
            console: true,
        },
    });
}

if (import.meta.main) {
    const log = createLogger({ service: "blob" });
    const { sql, metadata } = metadataFromEnv();
    await migrate(sql);
    const multipart = multipartFromEnv();
    const store = await storeFromEnv(log);
    const server = startServer({ log, store, metadata, multipart });
    log.info("listening", { port: server.port });
    startSweeper({
        metadata,
        multipart,
        log,
        intervalMs: numberFromEnv("UPLOAD_SWEEP_INTERVAL", 600) * 1000,
    });
}
