import type { SQL } from "bun";
import type { FileStatusStore } from "./checksum";
import type { ProcessedEvents } from "./runner";

// Appended to the metadata schema. Existing files predate verification, so
// they default to "ready"; uploads insert "processing" while events are on.
export const consumerSchema = `
ALTER TABLE files ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ready';
ALTER TABLE files ADD COLUMN IF NOT EXISTS status_reason text;
DO $$ BEGIN
    ALTER TABLE files ADD CONSTRAINT files_status_check
        CHECK (status IN ('processing', 'ready', 'rejected'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE TABLE IF NOT EXISTS processed_events (
    consumer text NOT NULL,
    event_id text NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (consumer, event_id)
);
`;

export function postgresProcessedEvents(
    sql: SQL,
    consumer: string,
): ProcessedEvents {
    return {
        async has(eventId) {
            const rows = await sql`
                SELECT 1 FROM processed_events
                WHERE consumer = ${consumer} AND event_id = ${eventId}`;
            return rows.length > 0;
        },
        async mark(eventId) {
            await sql`
                INSERT INTO processed_events (consumer, event_id)
                VALUES (${consumer}, ${eventId})
                ON CONFLICT DO NOTHING`;
        },
    };
}

export function postgresStatusStore(sql: SQL): FileStatusStore {
    return {
        async settle(ownerId, fileId, status, reason) {
            // The status guard makes this a no-op for a deleted file or one
            // that has already settled.
            const result = await sql`
                UPDATE files
                SET status = ${status}, status_reason = ${reason ?? null}
                WHERE id = ${fileId} AND owner_id = ${ownerId}
                    AND status = 'processing'`;
            return result.count > 0;
        },
    };
}
