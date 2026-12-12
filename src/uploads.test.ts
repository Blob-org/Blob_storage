import { afterEach, beforeAll, expect, test } from "bun:test";
import {
    type CryptoKey,
    createLocalJWKSet,
    exportJWK,
    generateKeyPair,
    SignJWT,
} from "jose";
import { startServer } from "./app";
import { createVerifier, type Verify } from "./auth";
import { createLogger } from "./log";
import { createMemoryMetadata } from "./metadata";
import { createMemoryMultipart } from "./multipart";
import { createMemoryStore, fileKey } from "./storage";
import { sweepExpiredUploads } from "./sweeper";
import { partSizeFor } from "./uploads";

const ISSUER = "http://auth.test";
const servers: ReturnType<typeof startServer>[] = [];
let privateKey: CryptoKey;
let verify: Verify;

beforeAll(async () => {
    const pair = await generateKeyPair("EdDSA");
    privateKey = pair.privateKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "test" };
    verify = createVerifier({
        keys: createLocalJWKSet({ keys: [jwk] }),
        issuer: ISSUER,
        audience: "blob_storage",
    });
});

afterEach(() => {
    for (const server of servers.splice(0)) server.stop(true);
});

const token = (userId: string) =>
    new SignJWT({})
        .setProtectedHeader({ alg: "EdDSA", kid: "test" })
        .setSubject(userId)
        .setIssuer(ISSUER)
        .setAudience("blob_storage")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);

const sha256 = (data: Uint8Array) =>
    new Bun.CryptoHasher("sha256").update(data).digest("hex");

// Form POST up to 10 bytes, parts of 4 bytes, multipart up to 100 bytes.
function setup(
    options: {
        uploadTtl?: number;
        maxOpenUploads?: number;
        maxUserBytes?: number;
    } = {},
) {
    const store = createMemoryStore();
    const metadata = createMemoryMetadata();
    const multipart = createMemoryMultipart();
    const raw: string[] = [];
    const server = startServer({
        port: 0,
        store,
        metadata,
        multipart,
        verify,
        corsOrigin: "http://app.test",
        maxUploadBytes: 10,
        maxMultipartBytes: 100,
        maxOpenUploads: options.maxOpenUploads ?? 5,
        maxUserBytes: options.maxUserBytes,
        partUrlTtl: 60,
        uploadTtl: options.uploadTtl ?? 600,
        minPartSize: 4,
        log: createLogger({
            service: "blob",
            level: "debug",
            write: (line) => raw.push(line),
        }),
    });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;
    async function call(
        user: string,
        method: string,
        path: string,
        body?: unknown,
    ) {
        const response = await fetch(`${base}${path}`, {
            method,
            headers: {
                Authorization: `Bearer ${await token(user)}`,
                ...(body ? { "Content-Type": "application/json" } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
        });
        const text = await response.text();
        return {
            status: response.status,
            body: text ? JSON.parse(text) : null,
        };
    }
    return { store, metadata, multipart, raw, call };
}

const bytes = (n: number) => new Uint8Array(n).map((_, i) => i % 251);

// Starts an upload of `data` and sends every part, as a browser would.
async function sendAll(
    ctx: ReturnType<typeof setup>,
    user: string,
    data: Uint8Array,
) {
    const started = await ctx.call(user, "POST", "/uploads", {
        name: "big.bin",
        size: data.byteLength,
        type: "application/octet-stream",
        sha256: sha256(data),
    });
    expect(started.status).toBe(200);
    const upload = started.body;
    const numbers = Array.from({ length: upload.partCount }, (_, i) => i + 1);
    const signed = await ctx.call(user, "POST", `/uploads/${upload.id}/parts`, {
        partNumbers: numbers,
    });
    expect(signed.status).toBe(200);
    const s3UploadId = ctx.metadata.uploads.get(upload.id)?.s3UploadId ?? "";
    for (const part of signed.body.parts) {
        const start = (part.partNumber - 1) * upload.partSize;
        ctx.multipart.putPart(
            s3UploadId,
            part.partNumber,
            data.slice(start, start + part.size),
        );
    }
    return upload;
}

test("part size is the minimum until S3's 10,000-part limit needs more", () => {
    const MiB = 1024 * 1024;
    expect(partSizeFor(1)).toBe(16 * MiB);
    expect(partSizeFor(5 * 1024 * MiB)).toBe(16 * MiB);
    expect(partSizeFor(200 * 1024 * MiB)).toBe(21 * MiB);
});

test("a multipart upload completes into a record and a file.uploaded event", async () => {
    const ctx = setup();
    const data = bytes(18);
    const upload = await sendAll(ctx, "u1", data);
    expect(upload.partSize).toBe(4);
    expect(upload.partCount).toBe(5);

    const done = await ctx.call("u1", "POST", `/uploads/${upload.id}/complete`);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
        id: upload.fileId,
        name: "big.bin",
        size: 18,
        sha256: sha256(data),
        status: "processing",
    });
    const object = ctx.multipart.objects.get(fileKey("u1", upload.fileId));
    expect(object?.data).toEqual(data);
    expect(object?.opts.contentDisposition).toBe(
        "attachment; filename*=UTF-8''big.bin",
    );
    expect(ctx.metadata.outbox).toHaveLength(1);
    expect(ctx.metadata.outbox[0]?.payload).toMatchObject({
        fileId: upload.fileId,
        size: 18,
    });

    // A retry after a lost response gets the same record and writes nothing.
    const again = await ctx.call(
        "u1",
        "POST",
        `/uploads/${upload.id}/complete`,
    );
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(upload.fileId);
    expect(ctx.metadata.outbox).toHaveLength(1);

    const files = await ctx.call("u1", "GET", "/files");
    expect(files.body.files.map((f: { id: string }) => f.id)).toEqual([
        upload.fileId,
    ]);
    // Completed uploads are no longer open.
    expect((await ctx.call("u1", "GET", "/uploads")).body.uploads).toEqual([]);
});

test("initiate validates its input and points small files to POST /upload", async () => {
    const { call } = setup();
    const good = { name: "a.bin", size: 50, sha256: "a".repeat(64) };
    const cases: [Record<string, unknown>, number][] = [
        [{ ...good, name: "" }, 400],
        [{ ...good, name: "x".repeat(256) }, 400],
        [{ ...good, size: 1.5 }, 400],
        [{ ...good, sha256: "nothex" }, 400],
        [{ ...good, size: 101 }, 413],
    ];
    for (const [body, status] of cases) {
        expect((await call("u1", "POST", "/uploads", body)).status).toBe(
            status,
        );
    }
    const small = await call("u1", "POST", "/uploads", { ...good, size: 10 });
    expect(small.status).toBe(400);
    expect(small.body.maxUploadBytes).toBe(10);

    const odd = await call("u1", "POST", "/uploads", {
        ...good,
        type: "text/html\r\nX-Evil: 1",
    });
    expect(odd.status).toBe(200);
    expect(odd.body.type).toBe("application/octet-stream");
});

test("presigning refuses part numbers outside the upload", async () => {
    const { call } = setup();
    const { body: upload } = await call("u1", "POST", "/uploads", {
        name: "a.bin",
        size: 12,
        sha256: "a".repeat(64),
    });
    for (const partNumbers of [[], [0], [4], [1, 1], ["1"]]) {
        const res = await call("u1", "POST", `/uploads/${upload.id}/parts`, {
            partNumbers,
        });
        expect(res.status).toBe(400);
    }
    const ok = await call("u1", "POST", `/uploads/${upload.id}/parts`, {
        partNumbers: [3, 1],
    });
    expect(ok.body.parts.map((p: { size: number }) => p.size)).toEqual([4, 4]);
});

test("complete names the missing parts, and resume lists the ones received", async () => {
    const ctx = setup();
    const data = bytes(12);
    const { body: upload } = await ctx.call("u1", "POST", "/uploads", {
        name: "a.bin",
        size: 12,
        sha256: sha256(data),
    });
    await ctx.call("u1", "POST", `/uploads/${upload.id}/parts`, {
        partNumbers: [1, 2, 3],
    });
    const s3Id = ctx.metadata.uploads.get(upload.id)?.s3UploadId ?? "";
    ctx.multipart.putPart(s3Id, 2, data.slice(4, 8));

    const early = await ctx.call(
        "u1",
        "POST",
        `/uploads/${upload.id}/complete`,
    );
    expect(early.status).toBe(409);
    expect(early.body.missing).toEqual([1, 3]);

    const parts = await ctx.call("u1", "GET", `/uploads/${upload.id}/parts`);
    expect(
        parts.body.parts.map((p: { partNumber: number }) => p.partNumber),
    ).toEqual([2]);
    // Another device finds it by listing open uploads.
    const open = await ctx.call("u1", "GET", "/uploads");
    expect(open.body.uploads[0]).toMatchObject({
        id: upload.id,
        sha256: sha256(data),
    });
});

test("a size mismatch deletes the object and aborts the upload", async () => {
    const ctx = setup();
    const upload = await sendAll(ctx, "u1", bytes(12));
    // A part that doesn't match its signed length, as S3 would never allow.
    const s3Id = ctx.metadata.uploads.get(upload.id)?.s3UploadId ?? "";
    ctx.multipart.uploads.get(s3Id)?.parts.set(3, bytes(2));

    const done = await ctx.call("u1", "POST", `/uploads/${upload.id}/complete`);
    expect(done.status).toBe(422);
    expect(ctx.multipart.objects.size).toBe(0);
    expect(ctx.metadata.files.size).toBe(0);
    expect(ctx.metadata.uploads.get(upload.id)?.status).toBe("aborted");
});

test("other users' uploads are 404, aborted and expired ones 410", async () => {
    const ctx = setup();
    const upload = await sendAll(ctx, "u1", bytes(12));
    for (const [method, path] of [
        ["GET", `/uploads/${upload.id}/parts`],
        ["POST", `/uploads/${upload.id}/complete`],
        ["DELETE", `/uploads/${upload.id}`],
    ] as const) {
        expect((await ctx.call("u2", method, path)).status).toBe(404);
    }

    expect(
        (await ctx.call("u1", "DELETE", `/uploads/${upload.id}`)).status,
    ).toBe(204);
    expect(ctx.multipart.uploads.size).toBe(0);
    expect(
        (await ctx.call("u1", "POST", `/uploads/${upload.id}/complete`)).status,
    ).toBe(410);

    const stale = setup({ uploadTtl: -1 });
    const { body } = await stale.call("u1", "POST", "/uploads", {
        name: "a.bin",
        size: 12,
        sha256: "a".repeat(64),
    });
    expect(
        (
            await stale.call("u1", "POST", `/uploads/${body.id}/parts`, {
                partNumbers: [1],
            })
        ).status,
    ).toBe(410);
});

test("abort answers 409 once the upload completed", async () => {
    const ctx = setup();
    const upload = await sendAll(ctx, "u1", bytes(12));
    await ctx.call("u1", "POST", `/uploads/${upload.id}/complete`);
    expect(
        (await ctx.call("u1", "DELETE", `/uploads/${upload.id}`)).status,
    ).toBe(409);
});

test("at most maxOpenUploads uploads are open per user", async () => {
    const { call } = setup({ maxOpenUploads: 2 });
    const body = { name: "a.bin", size: 12, sha256: "a".repeat(64) };
    expect((await call("u1", "POST", "/uploads", body)).status).toBe(200);
    expect((await call("u1", "POST", "/uploads", body)).status).toBe(200);
    const third = await call("u1", "POST", "/uploads", body);
    expect(third.status).toBe(429);
    expect(third.body.code).toBe("too_many_uploads");
    expect((await call("u2", "POST", "/uploads", body)).status).toBe(200);
});

test("an upload that would pass the user's quota is refused before S3 is asked", async () => {
    const ctx = setup({ maxUserBytes: 40 });
    const done = await sendAll(ctx, "u1", bytes(12));
    await ctx.call("u1", "POST", `/uploads/${done.id}/complete`);
    // 12 stored + 16 reserved by an open upload = 28.
    await sendAll(ctx, "u1", bytes(16));

    const body = { name: "b.bin", size: 13, sha256: "b".repeat(64) };
    const over = await ctx.call("u1", "POST", "/uploads", body);
    expect(over.status).toBe(413);
    expect(over.body).toMatchObject({
        code: "quota_exceeded",
        usedBytes: 28,
        maxUserBytes: 40,
    });
    // Only the open one is still in S3; no new upload was started.
    expect(ctx.multipart.uploads.size).toBe(1);
    // Exactly at the quota fits; another user has their own.
    const fits = { ...body, size: 12 };
    expect((await ctx.call("u1", "POST", "/uploads", fits)).status).toBe(200);
    expect((await ctx.call("u2", "POST", "/uploads", body)).status).toBe(200);
});

test("erasure aborts open uploads and removes every upload row", async () => {
    const ctx = setup();
    const done = await sendAll(ctx, "u1", bytes(12));
    await ctx.call("u1", "POST", `/uploads/${done.id}/complete`);
    await sendAll(ctx, "u1", bytes(16));
    await sendAll(ctx, "u2", bytes(16));

    const erased = await ctx.call("u1", "DELETE", "/files");
    expect(erased.status).toBe(200);
    expect(erased.body.deleted).toBe(1);
    expect([...ctx.metadata.uploads.values()].map((u) => u.ownerId)).toEqual([
        "u2",
    ]);
    // Only u2's S3 upload is left.
    expect(ctx.multipart.uploads.size).toBe(1);
});

test("deleting a file removes its upload row", async () => {
    const ctx = setup();
    const upload = await sendAll(ctx, "u1", bytes(12));
    await ctx.call("u1", "POST", `/uploads/${upload.id}/complete`);
    expect(
        (await ctx.call("u1", "DELETE", `/files/${upload.fileId}`)).status,
    ).toBe(204);
    expect(ctx.metadata.uploads.size).toBe(0);
});

test("part URLs are never logged", async () => {
    const ctx = setup();
    await sendAll(ctx, "u1", bytes(12));
    expect(ctx.raw.join("\n")).not.toContain("memory://");
});

test("a retry after S3 joined the parts but the record failed still finishes", async () => {
    const ctx = setup();
    const upload = await sendAll(ctx, "u1", bytes(12));
    const insert = ctx.metadata.insertFile;
    ctx.metadata.insertFile = async () => {
        throw new Error("postgres down");
    };
    const failed = await ctx.call(
        "u1",
        "POST",
        `/uploads/${upload.id}/complete`,
    );
    expect(failed.status).toBe(502);
    // S3 joined the parts; the row is still open.
    expect(ctx.multipart.objects.size).toBe(1);
    expect(ctx.metadata.uploads.get(upload.id)?.status).toBe("open");

    ctx.metadata.insertFile = insert;
    // Even past expiry, the joined object gets its record.
    const row = ctx.metadata.uploads.get(upload.id);
    if (row) row.expiresAt = new Date(Date.now() - 1000).toISOString();
    const retry = await ctx.call(
        "u1",
        "POST",
        `/uploads/${upload.id}/complete`,
    );
    expect(retry.status).toBe(200);
    expect(ctx.metadata.files.has(upload.fileId)).toBe(true);
});

test("the sweeper expires stale uploads and removes orphaned objects", async () => {
    const ctx = setup();
    const log = createLogger({ service: "blob", write: () => {} });
    // One with parts still in S3, one whose parts S3 joined without a record.
    const stale = await sendAll(ctx, "u1", bytes(12));
    const orphan = await sendAll(ctx, "u1", bytes(16));
    const orphanRow = ctx.metadata.uploads.get(orphan.id);
    const key = fileKey("u1", orphan.fileId);
    await ctx.multipart.complete(
        key,
        orphanRow?.s3UploadId ?? "",
        (await ctx.multipart.listParts(key, orphanRow?.s3UploadId ?? "")) ?? [],
    );
    expect(ctx.multipart.objects.has(key)).toBe(true);
    for (const row of ctx.metadata.uploads.values()) {
        row.expiresAt = new Date(Date.now() - 1000).toISOString();
    }

    const count = await sweepExpiredUploads({
        metadata: ctx.metadata,
        multipart: ctx.multipart,
        log,
    });
    expect(count).toBe(2);
    expect(ctx.metadata.uploads.get(stale.id)?.status).toBe("expired");
    expect(ctx.metadata.uploads.get(orphan.id)?.status).toBe("expired");
    expect(ctx.multipart.uploads.size).toBe(0);
    expect(ctx.multipart.objects.size).toBe(0);
    // Nothing left to do on a second run.
    expect(
        await sweepExpiredUploads({
            metadata: ctx.metadata,
            multipart: ctx.multipart,
            log,
        }),
    ).toBe(0);
});

test("erasure also aborts S3 uploads no row knows about", async () => {
    const ctx = setup();
    await ctx.multipart.create(fileKey("u1", "stray"), {
        type: "text/plain",
        contentDisposition: "attachment",
    });
    await ctx.multipart.create(fileKey("u2", "keep"), {
        type: "text/plain",
        contentDisposition: "attachment",
    });
    expect((await ctx.call("u1", "DELETE", "/files")).status).toBe(200);
    expect([...ctx.multipart.uploads.values()].map((u) => u.key)).toEqual([
        fileKey("u2", "keep"),
    ]);
});
