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

export function createPostgresMetadata(sql: SQL): MetadataStore & Outbox {
    return {
        async insertFile(record, requestId) {
            const event = uploadedEvent(record, requestId);
            // Bun.sql sends a plain object as jsonb; a JSON string would be
            // stored as a jsonb string instead.
            await sql.begin(async (tx) => {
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
            });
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
        async deleteFile(ownerId, id) {
            const rows = await sql`
                DELETE FROM files WHERE owner_id = ${ownerId} AND id = ${id}
                RETURNING id`;
            return rows.length > 0;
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
    const outbox: MemoryOutboxRow[] = [];
    const store: MetadataStore &
        Outbox & { files: typeof files; outbox: typeof outbox } = {
        files,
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
        async deleteFile(ownerId, id) {
            if (files.get(id)?.ownerId !== ownerId) return false;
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
