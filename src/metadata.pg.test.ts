import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { SQL } from "bun";
import {
    createPostgresMetadata,
    type FileRecord,
    migrate,
    type OutboxEvent,
    type UploadRecord,
} from "./metadata";

// Runs against a real Postgres when TEST_DATABASE_URL is set (CI starts
// one); skipped otherwise. The database is wiped, so never point it at real
// data.
const url = process.env.TEST_DATABASE_URL;
const pgTest = url ? test : test.skip;

let sql: SQL;
let metadata: ReturnType<typeof createPostgresMetadata>;

beforeAll(async () => {
    if (!url) return;
    sql = new SQL(url);
    await migrate(sql);
    // Twice, as two instances starting together would.
    await Promise.all([migrate(sql), migrate(sql)]);
    metadata = createPostgresMetadata(sql);
});

beforeEach(async () => {
    if (url) await sql`TRUNCATE files, outbox, uploads`;
});

afterAll(async () => {
    await sql?.close();
});

const record = (ownerId = "user-1", at = new Date()): FileRecord => ({
    id: crypto.randomUUID(),
    ownerId,
    name: "räksmörgås.txt",
    size: 30 * 1024 * 1024 * 1024,
    type: "text/plain",
    sha256: "ab".repeat(32),
    createdAt: at.toISOString(),
    status: "processing",
});

pgTest("settles a status once, and only from processing", async () => {
    const file = record();
    await metadata.insertFile(file, "req-1");
    expect((await metadata.getFile("user-1", file.id))?.status).toBe(
        "processing",
    );

    expect(
        await metadata.settleStatus(
            "user-1",
            file.id,
            "rejected",
            "checksum mismatch",
        ),
    ).toBe(true);
    expect(await metadata.settleStatus("user-1", file.id, "ready")).toBe(false);
    expect(await metadata.settleStatus("user-2", file.id, "ready")).toBe(false);
    expect(await metadata.getFile("user-1", file.id)).toMatchObject({
        status: "rejected",
        statusReason: "checksum mismatch",
    });

    await metadata.deleteFile("user-1", file.id);
    expect(await metadata.settleStatus("user-1", file.id, "ready")).toBe(false);
});

pgTest("a file record and its event are written together", async () => {
    const file = record();
    await metadata.insertFile(file, "req-1");

    expect(await metadata.getFile("user-1", file.id)).toEqual(file);
    expect(await metadata.getFile("someone-else", file.id)).toBeNull();
    const [event] = await sql`SELECT * FROM outbox`;
    expect(event.type).toBe("file.uploaded");
    expect(event.request_id).toBe("req-1");
    expect(event.payload).toEqual({
        eventId: event.id,
        fileId: file.id,
        ownerId: file.ownerId,
        name: file.name,
        size: file.size,
        type: file.type,
        sha256: file.sha256,
        createdAt: file.createdAt,
        requestId: "req-1",
    });
});

pgTest("no event is queued when the record can't be written", async () => {
    const file = record();
    await metadata.insertFile(file, "req-1");
    await sql`DELETE FROM outbox`;

    // Same id again: the record insert fails, so the transaction rolls back.
    expect(metadata.insertFile(file, "req-2")).rejects.toThrow();
    expect(await sql`SELECT * FROM outbox`).toHaveLength(0);
});

pgTest("no record is kept when the event can't be queued", async () => {
    await sql`ALTER TABLE outbox ADD CONSTRAINT test_block CHECK (request_id <> 'blocked')`;
    try {
        const file = record();
        expect(metadata.insertFile(file, "blocked")).rejects.toThrow();
        expect(await metadata.getFile("user-1", file.id)).toBeNull();
    } finally {
        await sql`ALTER TABLE outbox DROP CONSTRAINT test_block`;
    }
});

pgTest("lists newest first and deletes only the owner's records", async () => {
    const older = record("user-1", new Date(Date.now() - 1000));
    const newer = record("user-1");
    const other = record("user-2");
    for (const file of [older, newer, other]) {
        await metadata.insertFile(file, "r");
    }

    expect(await metadata.listFiles("user-1")).toEqual([newer, older]);
    expect(await metadata.deleteFile("user-2", older.id)).toBe(false);
    expect(await metadata.deleteFile("user-1", older.id)).toBe(true);
    expect(await metadata.deleteAllFiles("user-1")).toBe(1);
    expect(await metadata.listFiles("user-1")).toEqual([]);
    expect(await metadata.listFiles("user-2")).toEqual([other]);
});

pgTest(
    "drain publishes in order and removes what the broker accepted",
    async () => {
        for (const id of ["r1", "r2", "r3"]) {
            await metadata.insertFile(record(), id);
        }
        const sent: string[] = [];
        const result = await metadata.drain(
            10,
            async (event) => {
                if (event.requestId === "r2") throw new Error("nope");
                sent.push(event.requestId);
            },
            () => 60_000,
        );

        expect(result).toEqual({ published: 2, failed: 1 });
        expect(sent).toEqual(["r1", "r3"]);
        const left = await sql`
        SELECT request_id, attempts, last_error,
               next_attempt_at > now() + interval '50 seconds' AS later
        FROM outbox`;
        expect(left).toEqual([
            {
                request_id: "r2",
                attempts: 1,
                last_error: "Error: nope",
                later: true,
            },
        ]);

        // Not due yet, so a second drain leaves it alone.
        expect(
            await metadata.drain(
                10,
                async () => {},
                () => 0,
            ),
        ).toEqual({
            published: 0,
            failed: 0,
        });
    },
);

pgTest("two relays draining at once send each event once", async () => {
    for (let i = 0; i < 20; i++) await metadata.insertFile(record(), `r${i}`);
    const sent: string[] = [];
    const publish = async (event: OutboxEvent) => {
        await Bun.sleep(1);
        sent.push(event.id);
    };

    await Promise.all([
        metadata.drain(20, publish, () => 0),
        metadata.drain(20, publish, () => 0),
    ]);
    await metadata.drain(20, publish, () => 0);

    expect(sent).toHaveLength(20);
    expect(new Set(sent).size).toBe(20);
});

const upload = (
    ownerId = "user-1",
    expiresAt = new Date(Date.now() + 60_000),
): UploadRecord => ({
    id: crypto.randomUUID(),
    fileId: crypto.randomUUID(),
    ownerId,
    s3UploadId: "s3-upload",
    name: "big.bin",
    size: 6 * 1024 * 1024 * 1024,
    type: "application/octet-stream",
    sha256: "cd".repeat(32),
    partSize: 16 * 1024 * 1024,
    partCount: 384,
    status: "open",
    createdAt: new Date().toISOString(),
    expiresAt: expiresAt.toISOString(),
});

// No byte limit unless a test sets one.
const limits = (maxOpen: number, maxBytes = Number.MAX_SAFE_INTEGER) => ({
    maxOpen,
    maxBytes,
});

pgTest(
    "completing an upload writes the file, its event and the status together",
    async () => {
        const u = upload();
        await metadata.createUpload(u, limits(5));
        expect(await metadata.getUpload("user-1", u.id)).toEqual(u);
        expect(await metadata.getUpload("user-2", u.id)).toBeNull();

        const file = { ...record(), id: u.fileId, size: u.size };
        await metadata.lockUpload("user-1", u.id, async (row, tx) => {
            expect(row?.status).toBe("open");
            await tx.complete(file, "req-9");
        });
        expect((await metadata.getUpload("user-1", u.id))?.status).toBe(
            "completed",
        );
        expect((await metadata.getFile("user-1", u.fileId))?.size).toBe(u.size);
        const [{ count }] =
            await sql`SELECT count(*)::int AS count FROM outbox`;
        expect(count).toBe(1);

        // A failure inside the lock rolls everything back.
        const v = upload();
        await metadata.createUpload(v, limits(5));
        await expect(
            metadata.lockUpload("user-1", v.id, async (_row, tx) => {
                await tx.complete({ ...record(), id: v.fileId }, "req-10");
                throw new Error("boom");
            }),
        ).rejects.toThrow("boom");
        expect((await metadata.getUpload("user-1", v.id))?.status).toBe("open");
        expect(await metadata.getFile("user-1", v.fileId)).toBeNull();
    },
);

pgTest("the upload lock serialises two callers", async () => {
    const u = upload();
    await metadata.createUpload(u, limits(5));
    const order: string[] = [];
    await Promise.all([
        metadata.lockUpload("user-1", u.id, async (_row, tx) => {
            order.push("a start");
            await Bun.sleep(50);
            await tx.setStatus("aborted");
            order.push("a end");
        }),
        Bun.sleep(10).then(() =>
            metadata.lockUpload("user-1", u.id, async (row) => {
                order.push(`b sees ${row?.status}`);
            }),
        ),
    ]);
    expect(order).toEqual(["a start", "a end", "b sees aborted"]);
});

pgTest("lists open, unexpired uploads and erases an owner's rows", async () => {
    const fresh = upload();
    const stale = upload("user-1", new Date(Date.now() - 1000));
    const other = upload("user-2");
    for (const u of [fresh, stale, other])
        await metadata.createUpload(u, limits(5));

    expect((await metadata.listOpenUploads("user-1")).map((u) => u.id)).toEqual(
        [fresh.id],
    );
    expect(
        (await metadata.listOpenUploads("user-1", true))
            .map((u) => u.id)
            .sort(),
    ).toEqual([fresh.id, stale.id].sort());
    expect(await metadata.deleteAllUploads("user-1")).toBe(2);
    expect(await metadata.getUpload("user-2", other.id)).not.toBeNull();
});

pgTest("the open-upload cap holds under parallel inserts", async () => {
    const results = await Promise.all(
        Array.from({ length: 6 }, () =>
            metadata.createUpload(upload(), limits(3)),
        ),
    );
    expect(results.filter((r) => r === "created")).toHaveLength(3);
    expect(results.filter((r) => r === "too_many_uploads")).toHaveLength(3);
    // Expired uploads don't count.
    expect(
        await metadata.createUpload(
            upload("user-2", new Date(Date.now() - 1000)),
            limits(1),
        ),
    ).toBe("created");
    expect(await metadata.createUpload(upload("user-2"), limits(1))).toBe(
        "created",
    );
    const expired = await metadata.listExpiredUploads(10);
    expect(expired.map((u) => u.ownerId)).toEqual(["user-2"]);
});

pgTest("the byte quota counts files and open uploads, atomically", async () => {
    const GiB = 1024 ** 3;
    // upload() declares 6 GiB.
    await metadata.insertFile(
        { ...record(), id: crypto.randomUUID(), size: 3 * GiB },
        "req-q",
    );
    expect(await metadata.usedBytes("user-1")).toBe(3 * GiB);

    // 3 + 6 fits in 10; a second 6 GiB upload doesn't, even in parallel.
    const results = await Promise.all([
        metadata.createUpload(upload(), limits(5, 10 * GiB)),
        metadata.createUpload(upload(), limits(5, 10 * GiB)),
    ]);
    expect(results.sort()).toEqual(["created", "quota_exceeded"]);
    expect(await metadata.usedBytes("user-1")).toBe(9 * GiB);

    // Expired uploads and other owners don't count.
    await metadata.createUpload(
        upload("user-1", new Date(Date.now() - 1000)),
        limits(5),
    );
    await metadata.createUpload(upload("user-2"), limits(5));
    expect(await metadata.usedBytes("user-1")).toBe(9 * GiB);
    expect(await metadata.usedBytes("nobody")).toBe(0);
});
