import type { SQL } from "bun";
import type { ProcessedEvents } from "./runner";

// The consumers' own table, next to the metadata schema (src/metadata.ts).
// One row per event a consumer has finished.
export const consumerSchema = `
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
