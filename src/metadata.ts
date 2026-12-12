import { SQL } from "bun";

// "processing" until the checksum consumer has looked at the bytes, then
// "ready" or "rejected". Only ever moves out of "processing".
export type FileStatus = "processing" | "ready" | "rejected";

// The record of an uploaded file. The bytes live in S3; this lives in
// Postgres, next to the outbox, so both are written in one transaction.
export type FileRecord = {
    id: string;
    ownerId: string;
    name: string;
    size: number;
    type: string;
    sha256: string;
    createdAt: string;
    status: FileStatus;
    // Why a file was rejected; only set then.
    statusReason?: string;
};

// The body of a file.uploaded event (ADR 0010). `type` is the file's MIME
// type; the event's own name travels as the routing key. Consumers must
// treat `name` as untrusted input.
export type FileUploaded = Omit<
    FileRecord,
    "id" | "status" | "statusReason"
> & {
    eventId: string;
    fileId: string;
    requestId: string;
};

export type OutboxEvent = {
    id: string;
    // Event name, e.g. "file.uploaded". Used as the routing key.
    type: string;
    payload: Record<string, unknown>;
    requestId: string;
    attempts: number;
};

export type MetadataStore = {
    // Writes the record and its file.uploaded event in one transaction, so
    // there is never a record without an event or an event without a record.
    insertFile(record: FileRecord, requestId: string): Promise<void>;
    getFile(ownerId: string, id: string): Promise<FileRecord | null>;
    // Newest first.
    listFiles(ownerId: string): Promise<FileRecord[]>;
    // Bytes the owner holds or has reserved: every file record (rejected
    // ones too, their bytes are still stored) plus open, unexpired
    // multipart uploads, which count at their declared size.
    usedBytes(ownerId: string): Promise<number>;
    // True if a record was removed.
    deleteFile(ownerId: string, id: string): Promise<boolean>;
    // How many records were removed.
    deleteAllFiles(ownerId: string): Promise<number>;
    // Moves a file out of "processing". False if there is no such file
    // still processing (deleted, or already settled), so a repeat or late
    // event never undoes a final status.
    settleStatus(
        ownerId: string,
        id: string,
        status: Exclude<FileStatus, "processing">,
        reason?: string,
    ): Promise<boolean>;
};

// A multipart upload in progress (ADR 0012). "open" until it is completed,
// aborted by its owner, or expired by the sweeper.
export type UploadStatus = "open" | "completed" | "aborted" | "expired";

export type UploadRecord = {
    id: string;
    // The file's id once completed; also the object key's last segment.
    fileId: string;
    ownerId: string;
    // S3's own id for the multipart upload.
    s3UploadId: string;
    name: string;
    size: number;
    type: string;
    // Declared by the browser; the checksum consumer verifies it.
    sha256: string;
    partSize: number;
    partCount: number;
    status: UploadStatus;
    createdAt: string;
    expiresAt: string;
};

// What `lockUpload` lets its callback do while the upload's row is locked.
export type UploadTx = {
    // Inserts the file record and its file.uploaded event, and marks the
    // upload completed, all in the lock's transaction.
    complete(record: FileRecord, requestId: string): Promise<void>;
    setStatus(
        status: Exclude<UploadStatus, "open" | "completed">,
    ): Promise<void>;
};

// Why createUpload refused, or "created".
export type CreateUploadResult =
    | "created"
    | "too_many_uploads"
    | "quota_exceeded";

export type UploadStore = {
    // Inserts the row unless the owner already has `maxOpen` open, unexpired
    // uploads, or the upload would take their usedBytes past `maxBytes`.
    // Checked and inserted atomically per owner, so parallel calls can't
    // pass either limit together.
    createUpload(
        upload: UploadRecord,
        limits: { maxOpen: number; maxBytes: number },
    ): Promise<CreateUploadResult>;
    getUpload(ownerId: string, id: string): Promise<UploadRecord | null>;
    // Open and not yet past expiresAt, newest first. With
    // `includeExpired`, also open ones past it that the sweeper hasn't
    // reached yet.
    listOpenUploads(
        ownerId: string,
        includeExpired?: boolean,
    ): Promise<UploadRecord[]>;
    // Runs `fn` with the upload's row locked, so Complete, Abort, the
    // sweeper and erasure never act on the same upload at once. `fn` gets
    // null when the caller has no such upload.
    lockUpload<T>(
        ownerId: string,
        id: string,
        fn: (upload: UploadRecord | null, tx: UploadTx) => Promise<T>,
    ): Promise<T>;
    // Removes every upload row of an owner (erasure). How many went.
    deleteAllUploads(ownerId: string): Promise<number>;
    // Open uploads of any owner past expiresAt, oldest first, for the
    // sweeper.
    listExpiredUploads(limit: number): Promise<UploadRecord[]>;
};

export type DrainResult = { published: number; failed: number };

export type Outbox = {
    // Hands up to `limit` due events, oldest first, to `publish`. An event is
    // removed once `publish` resolves; if it throws, the event is retried
    // after `retryDelayMs(attempts)`. Several relays can drain at once: each
    // event is claimed by one of them.
    drain(
        limit: number,
        publish: (event: OutboxEvent) => Promise<void>,
        retryDelayMs: (attempts: number) => number,
    ): Promise<DrainResult>;
};

export function uploadedEvent(
    record: FileRecord,
    requestId: string,
): OutboxEvent {
    const eventId = crypto.randomUUID();
    const { id: fileId, status: _s, statusReason: _r, ...fields } = record;
    const payload: FileUploaded = { eventId, fileId, ...fields, requestId };
    return {
        id: eventId,
        type: "file.uploaded",
        payload,
        requestId,
        attempts: 0,
    };
}

// Idempotent, so every service instance (and the relay) runs it at startup.
// The advisory lock keeps two of them from creating the same table at once.
const schema = `
CREATE TABLE IF NOT EXISTS files (
    id uuid PRIMARY KEY,
    owner_id text NOT NULL,
    name text NOT NULL,
    size bigint NOT NULL,
    type text NOT NULL,
    sha256 text NOT NULL,
    created_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS files_owner_created
    ON files (owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS outbox (
    id uuid PRIMARY KEY,
    type text NOT NULL,
    payload jsonb NOT NULL,
    request_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    last_error text
);
CREATE INDEX IF NOT EXISTS outbox_due ON outbox (next_attempt_at);

-- Files from before verification existed count as ready.
ALTER TABLE files ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ready';
ALTER TABLE files ADD COLUMN IF NOT EXISTS status_reason text;
DO $$ BEGIN
    ALTER TABLE files ADD CONSTRAINT files_status_check
        CHECK (status IN ('processing', 'ready', 'rejected'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS uploads (
    id uuid PRIMARY KEY,
    file_id uuid NOT NULL UNIQUE,
    owner_id text NOT NULL,
    s3_upload_id text NOT NULL,
    name text NOT NULL,
    size bigint NOT NULL,
    type text NOT NULL,
    sha256 text NOT NULL,
    part_size bigint NOT NULL,
    part_count integer NOT NULL,
    status text NOT NULL
        CHECK (status IN ('open', 'completed', 'aborted', 'expired')),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS uploads_owner_status
    ON uploads (owner_id, status);
CREATE INDEX IF NOT EXISTS uploads_open_expiry
    ON uploads (expires_at) WHERE status = 'open';
`;

export async function migrate(sql: SQL) {
    await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('blob_storage.migrate'))`;
        await tx.unsafe(schema);
    });
}

type FileRow = {
    id: string;
    owner_id: string;
    name: string;
    size: string | number;
    type: string;
    sha256: string;
    created_at: Date;
    status: FileStatus;
    status_reason: string | null;
};

const toRecord = (row: FileRow): FileRecord => ({
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    // bigint comes back as a string.
    size: Number(row.size),
    type: row.type,
    sha256: row.sha256,
    createdAt: row.created_at.toISOString(),
    status: row.status,
    ...(row.status_reason ? { statusReason: row.status_reason } : {}),
});

type UploadRow = {
    id: string;
    file_id: string;
    owner_id: string;
    s3_upload_id: string;
    name: string;
    size: string | number;
    type: string;
    sha256: string;
    part_size: string | number;
    part_count: number;
    status: UploadStatus;
    created_at: Date;
    expires_at: Date;
};

const toUpload = (row: UploadRow): UploadRecord => ({
    id: row.id,
    fileId: row.file_id,
    ownerId: row.owner_id,
    s3UploadId: row.s3_upload_id,
    name: row.name,
    size: Number(row.size),
    type: row.type,
    sha256: row.sha256,
    partSize: Number(row.part_size),
    partCount: row.part_count,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
});

// Written in the caller's transaction, so the record and its event commit
// (or roll back) with whatever else that transaction does.
async function insertFileWith(tx: SQL, record: FileRecord, requestId: string) {
    const event = uploadedEvent(record, requestId);
    // Bun.sql sends a plain object as jsonb; a JSON string would be
    // stored as a jsonb string instead.
    await tx`
        INSERT INTO files (id, owner_id, name, size, type, sha256,
                           created_at, status)
        VALUES (${record.id}, ${record.ownerId}, ${record.name},
                ${record.size}, ${record.type}, ${record.sha256},
                ${record.createdAt}, ${record.status})`;
    await tx`
        INSERT INTO outbox (id, type, payload, request_id)
        VALUES (${event.id}, ${event.type},
                ${event.payload},
                ${event.requestId})`;
}

async function usedBytesWith(sql: SQL, ownerId: string): Promise<number> {
    // bigint sums come back as strings; a user's total fits a double.
    const [{ used }] = await sql`
        SELECT
            (SELECT coalesce(sum(size), 0) FROM files
                WHERE owner_id = ${ownerId})
          + (SELECT coalesce(sum(size), 0) FROM uploads
                WHERE owner_id = ${ownerId} AND status = 'open'
                    AND expires_at > now())
            AS used`;
    return Number(used);
}

export function createPostgresMetadata(
    sql: SQL,
): MetadataStore & UploadStore & Outbox {
    return {
        async insertFile(record, requestId) {
            await sql.begin((tx) => insertFileWith(tx, record, requestId));
        },
        async getFile(ownerId, id) {
            const rows: FileRow[] = await sql`
                SELECT * FROM files WHERE owner_id = ${ownerId} AND id = ${id}`;
            return rows[0] ? toRecord(rows[0]) : null;
        },
        async listFiles(ownerId) {
            const rows: FileRow[] = await sql`
                SELECT * FROM files WHERE owner_id = ${ownerId}
                ORDER BY created_at DESC`;
            return rows.map(toRecord);
        },
        async usedBytes(ownerId) {
            return usedBytesWith(sql, ownerId);
        },
        async deleteFile(ownerId, id) {
            // The upload row holds the name and digest too, so it goes with
            // the file.
            return sql.begin(async (tx) => {
                await tx`
                    DELETE FROM uploads
                    WHERE owner_id = ${ownerId} AND file_id = ${id}`;
                const rows = await tx`
                    DELETE FROM files
                    WHERE owner_id = ${ownerId} AND id = ${id}
                    RETURNING id`;
                return rows.length > 0;
            });
        },
        async deleteAllFiles(ownerId) {
            const rows = await sql`
                DELETE FROM files WHERE owner_id = ${ownerId} RETURNING id`;
            return rows.length;
        },
        async settleStatus(ownerId, id, status, reason) {
            const rows = await sql`
                UPDATE files
                SET status = ${status}, status_reason = ${reason ?? null}
                WHERE owner_id = ${ownerId} AND id = ${id}
                    AND status = 'processing'
                RETURNING id`;
            return rows.length > 0;
        },

        async createUpload(u, { maxOpen, maxBytes }) {
            return sql.begin(async (tx): Promise<CreateUploadResult> => {
                // Serialises this owner's inserts for the checks below.
                await tx`
                    SELECT pg_advisory_xact_lock(
                        hashtext('blob_storage.uploads'),
                        hashtext(${u.ownerId}))`;
                const [{ open }] = await tx`
                    SELECT count(*)::int AS open FROM uploads
                    WHERE owner_id = ${u.ownerId} AND status = 'open'
                        AND expires_at > now()`;
                if (open >= maxOpen) return "too_many_uploads";
                const used = await usedBytesWith(tx, u.ownerId);
                if (used + u.size > maxBytes) return "quota_exceeded";
                await tx`
                    INSERT INTO uploads (id, file_id, owner_id, s3_upload_id,
                                         name, size, type, sha256, part_size,
                                         part_count, status, created_at,
                                         expires_at)
                    VALUES (${u.id}, ${u.fileId}, ${u.ownerId},
                            ${u.s3UploadId}, ${u.name}, ${u.size}, ${u.type},
                            ${u.sha256}, ${u.partSize}, ${u.partCount},
                            ${u.status}, ${u.createdAt}, ${u.expiresAt})`;
                return "created";
            });
        },
        async getUpload(ownerId, id) {
            const rows: UploadRow[] = await sql`
                SELECT * FROM uploads
                WHERE owner_id = ${ownerId} AND id = ${id}`;
            return rows[0] ? toUpload(rows[0]) : null;
        },
        async listOpenUploads(ownerId, includeExpired = false) {
            const rows: UploadRow[] = await sql`
                SELECT * FROM uploads
                WHERE owner_id = ${ownerId} AND status = 'open'
                    AND (${includeExpired} OR expires_at > now())
                ORDER BY created_at DESC`;
            return rows.map(toUpload);
        },
        async lockUpload(ownerId, id, fn) {
            return sql.begin(async (tx) => {
                const rows: UploadRow[] = await tx`
                    SELECT * FROM uploads
                    WHERE owner_id = ${ownerId} AND id = ${id}
                    FOR UPDATE`;
                const upload = rows[0] ? toUpload(rows[0]) : null;
                return fn(upload, {
                    async complete(record, requestId) {
                        await insertFileWith(tx, record, requestId);
                        await tx`
                            UPDATE uploads SET status = 'completed'
                            WHERE id = ${id}`;
                    },
                    async setStatus(status) {
                        await tx`
                            UPDATE uploads SET status = ${status}
                            WHERE id = ${id}`;
                    },
                });
            });
        },
        async deleteAllUploads(ownerId) {
            const rows = await sql`
                DELETE FROM uploads WHERE owner_id = ${ownerId} RETURNING id`;
            return rows.length;
        },
        async listExpiredUploads(limit) {
            const rows: UploadRow[] = await sql`
                SELECT * FROM uploads
                WHERE status = 'open' AND expires_at <= now()
                ORDER BY expires_at
                LIMIT ${limit}`;
            return rows.map(toUpload);
        },

        // The claimed rows stay locked until the transaction ends, so another
        // relay skips them instead of publishing them a second time. A crash
        // after the broker accepted an event but before the commit sends it
        // again, which is why delivery is at-least-once.
        async drain(limit, publish, retryDelayMs) {
            const result: DrainResult = { published: 0, failed: 0 };
            await sql.begin(async (tx) => {
                const rows: {
                    id: string;
                    type: string;
                    payload: Record<string, unknown>;
                    request_id: string;
                    attempts: number;
                }[] = await tx`
                    SELECT id, type, payload, request_id, attempts FROM outbox
                    WHERE next_attempt_at <= now()
                    ORDER BY created_at
                    LIMIT ${limit}
                    FOR UPDATE SKIP LOCKED`;
                for (const row of rows) {
                    const event: OutboxEvent = {
                        id: row.id,
                        type: row.type,
                        payload: row.payload,
                        requestId: row.request_id,
                        attempts: row.attempts,
                    };
                    try {
                        await publish(event);
                        await tx`DELETE FROM outbox WHERE id = ${row.id}`;
                        result.published++;
                    } catch (error) {
                        const attempts = row.attempts + 1;
                        const delay = retryDelayMs(attempts);
                        await tx`
                            UPDATE outbox SET
                                attempts = ${attempts},
                                last_error = ${String(error)},
                                next_attempt_at = now() + ${delay} * interval '1 millisecond'
                            WHERE id = ${row.id}`;
                        result.failed++;
                    }
                }
            });
            return result;
        },
    };
}

type MemoryOutboxRow = OutboxEvent & { nextAttemptAt: number; error?: string };

// Same contract, in memory, for tests.
export function createMemoryMetadata() {
    const files = new Map<string, FileRecord>();
    const uploads = new Map<string, UploadRecord>();
    const outbox: MemoryOutboxRow[] = [];
    // One lock at a time per upload, like the row lock in Postgres.
    const locks = new Map<string, Promise<unknown>>();
    const store: MetadataStore &
        UploadStore &
        Outbox & {
            files: typeof files;
            uploads: typeof uploads;
            outbox: typeof outbox;
        } = {
        files,
        uploads,
        outbox,
        async insertFile(record, requestId) {
            if (files.has(record.id)) throw new Error("duplicate file id");
            files.set(record.id, { ...record });
            outbox.push({
                ...uploadedEvent(record, requestId),
                nextAttemptAt: 0,
            });
        },
        async getFile(ownerId, id) {
            const record = files.get(id);
            return record?.ownerId === ownerId ? { ...record } : null;
        },
        async listFiles(ownerId) {
            return [...files.values()]
                .filter((record) => record.ownerId === ownerId)
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        },
        async usedBytes(ownerId) {
            let used = 0;
            for (const record of files.values()) {
                if (record.ownerId === ownerId) used += record.size;
            }
            for (const upload of await store.listOpenUploads(ownerId)) {
                used += upload.size;
            }
            return used;
        },
        async deleteFile(ownerId, id) {
            if (files.get(id)?.ownerId !== ownerId) return false;
            for (const [key, upload] of uploads) {
                if (upload.fileId === id) uploads.delete(key);
            }
            return files.delete(id);
        },
        async deleteAllFiles(ownerId) {
            let count = 0;
            for (const [id, record] of files) {
                if (record.ownerId === ownerId && files.delete(id)) count++;
            }
            return count;
        },
        async settleStatus(ownerId, id, status, reason) {
            const record = files.get(id);
            if (record?.ownerId !== ownerId) return false;
            if (record.status !== "processing") return false;
            record.status = status;
            if (reason) record.statusReason = reason;
            return true;
        },
        async createUpload(upload, { maxOpen, maxBytes }) {
            if (uploads.has(upload.id)) throw new Error("duplicate upload id");
            const open = await store.listOpenUploads(upload.ownerId);
            if (open.length >= maxOpen) return "too_many_uploads";
            const used = await store.usedBytes(upload.ownerId);
            if (used + upload.size > maxBytes) return "quota_exceeded";
            uploads.set(upload.id, { ...upload });
            return "created";
        },
        async getUpload(ownerId, id) {
            const upload = uploads.get(id);
            return upload?.ownerId === ownerId ? { ...upload } : null;
        },
        async listOpenUploads(ownerId, includeExpired = false) {
            const now = new Date().toISOString();
            return [...uploads.values()]
                .filter(
                    (u) =>
                        u.ownerId === ownerId &&
                        u.status === "open" &&
                        (includeExpired || u.expiresAt > now),
                )
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
                .map((u) => ({ ...u }));
        },
        async lockUpload(ownerId, id, fn) {
            const previous = locks.get(id) ?? Promise.resolve();
            const run = previous
                .catch(() => {})
                .then(async () => {
                    const stored = uploads.get(id);
                    const upload =
                        stored?.ownerId === ownerId ? { ...stored } : null;
                    return fn(upload, {
                        async complete(record, requestId) {
                            await store.insertFile(record, requestId);
                            if (stored) stored.status = "completed";
                        },
                        async setStatus(status) {
                            if (stored) stored.status = status;
                        },
                    });
                });
            locks.set(id, run);
            run.finally(() => {
                if (locks.get(id) === run) locks.delete(id);
            }).catch(() => {});
            return run;
        },
        async deleteAllUploads(ownerId) {
            let count = 0;
            for (const [id, upload] of uploads) {
                if (upload.ownerId === ownerId && uploads.delete(id)) count++;
            }
            return count;
        },
        async listExpiredUploads(limit) {
            const now = new Date().toISOString();
            return [...uploads.values()]
                .filter((u) => u.status === "open" && u.expiresAt <= now)
                .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
                .slice(0, limit)
                .map((u) => ({ ...u }));
        },
        async drain(limit, publish, retryDelayMs) {
            const result: DrainResult = { published: 0, failed: 0 };
            const now = Date.now();
            const due = outbox
                .filter((row) => row.nextAttemptAt <= now)
                .slice(0, limit);
            for (const row of due) {
                try {
                    const { nextAttemptAt: _n, error: _e, ...event } = row;
                    await publish(event);
                    outbox.splice(outbox.indexOf(row), 1);
                    result.published++;
                } catch (error) {
                    row.attempts++;
                    row.error = String(error);
                    row.nextAttemptAt = now + retryDelayMs(row.attempts);
                    result.failed++;
                }
            }
            return result;
        },
    };
    return store;
}

export function metadataFromEnv() {
    const url = process.env.DATABASE_URL;
    if (!url) {
        throw new Error(
            "DATABASE_URL is not set. Point it at Postgres (see README).",
        );
    }
    const sql = new SQL(url);
    return { sql, metadata: createPostgresMetadata(sql) };
}
