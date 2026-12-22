import type { S3Client } from "bun";
import type { S3Clients } from "./s3Credentials";

type PutOptions = { type: string; contentDisposition?: string };

// Where files live. The routes only talk to this, so tests can swap S3 for
// an in-memory map.
export type FileStore = {
    put(
        key: string,
        data: Uint8Array | string,
        opts: PutOptions,
    ): Promise<void>;
    // null when the object doesn't exist.
    readJson<T>(key: string): Promise<T | null>;
    // SHA-256 (hex) and size of an object, read as a stream so large files
    // never sit in memory whole. null when the object doesn't exist.
    hash(key: string): Promise<{ sha256: string; size: number } | null>;
    exists(key: string): Promise<boolean>;
    // Every key that starts with `prefix`.
    list(prefix: string): Promise<string[]>;
    // Removing a key that doesn't exist is not an error, so a delete that
    // failed halfway can simply be retried.
    remove(key: string): Promise<void>;
    signedUrl(key: string, expiresIn: number): string;
};

// Every object sits under its owner's prefix, so looking a file up under the
// caller's prefix is also the ownership check. encodeURIComponent leaves "."
// alone, so ".." is escaped by hand to keep it from reading as a path segment.
export function fileKey(ownerId: string, id: string): string {
    const owner = encodeURIComponent(ownerId).replaceAll(".", "%2E");
    return `files/${owner}/${id}`;
}

// `presignClient` signs download URLs. Pass one with a different endpoint
// when clients reach S3 at another address than the server does (e.g. Docker:
// the server uses http://s3:9090, the browser http://localhost:9090).
// Signing is local, so it never makes a request.
//
// Pass a function instead of a client when credentials rotate (see
// s3Credentials.ts): each call then uses the clients current at that moment.
export function createS3Store(
    client: S3Client | S3Clients,
    presignClient?: S3Client,
): FileStore {
    const clients: S3Clients =
        typeof client === "function"
            ? client
            : () => ({ client, presignClient: presignClient ?? client });
    const s3 = () => clients().client;
    return {
        async put(key, data, opts) {
            await s3().write(key, data, opts);
        },
        async readJson(key) {
            const file = s3().file(key);
            return (await file.exists()) ? file.json() : null;
        },
        async hash(key) {
            const file = s3().file(key);
            if (!(await file.exists())) return null;
            return hashStream(file.stream());
        },
        async exists(key) {
            return s3().file(key).exists();
        },
        async list(prefix) {
            const client = s3();
            const keys: string[] = [];
            let continuationToken: string | undefined;
            do {
                const page = await client.list({ prefix, continuationToken });
                for (const object of page.contents ?? []) keys.push(object.key);
                continuationToken = page.isTruncated
                    ? page.nextContinuationToken
                    : undefined;
            } while (continuationToken);
            return keys;
        },
        async remove(key) {
            await s3().unlink(key);
        },
        signedUrl(key, expiresIn) {
            return clients().presignClient.presign(key, {
                expiresIn,
                method: "GET",
            });
        },
    };
}

export async function hashStream(
    stream: ReadableStream<Uint8Array>,
): Promise<{ sha256: string; size: number }> {
    const hasher = new Bun.CryptoHasher("sha256");
    let size = 0;
    const reader = stream.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hasher.update(value);
        size += value.byteLength;
    }
    return { sha256: hasher.digest("hex"), size };
}

type MemoryObject = PutOptions & { data: Uint8Array | string };

export function createMemoryStore() {
    const objects = new Map<string, MemoryObject>();
    const store: FileStore & { objects: Map<string, MemoryObject> } = {
        objects,
        async put(key, data, opts) {
            objects.set(key, { data, ...opts });
        },
        async readJson(key) {
            const object = objects.get(key);
            return object ? JSON.parse(String(object.data)) : null;
        },
        async hash(key) {
            const object = objects.get(key);
            if (!object) return null;
            const hasher = new Bun.CryptoHasher("sha256").update(object.data);
            const size =
                typeof object.data === "string"
                    ? Buffer.byteLength(object.data)
                    : object.data.byteLength;
            return { sha256: hasher.digest("hex"), size };
        },
        async exists(key) {
            return objects.has(key);
        },
        async list(prefix) {
            return [...objects.keys()].filter((key) => key.startsWith(prefix));
        },
        async remove(key) {
            objects.delete(key);
        },
        signedUrl(key, expiresIn) {
            return `memory://${key}?expiresIn=${expiresIn}`;
        },
    };
    return store;
}
