import { afterAll, expect, test } from "bun:test";
import { SQL } from "bun";
import { consumerSchema, postgresProcessedEvents } from "./postgres";

// Runs against a real Postgres when TEST_DATABASE_URL is set (CI starts
// one); skipped otherwise.
const url = process.env.TEST_DATABASE_URL;
const pgTest = url ? test : test.skip;
const sql = url ? new SQL(url) : undefined;

afterAll(async () => {
    await sql?.close();
});

pgTest("records processed events per consumer", async () => {
    if (!sql) return;
    // Twice, as two consumers starting together would.
    await sql.unsafe(consumerSchema);
    await sql.unsafe(consumerSchema);
    const eventId = crypto.randomUUID();
    const a = postgresProcessedEvents(sql, "consumer-a");
    const b = postgresProcessedEvents(sql, "consumer-b");

    expect(await a.has(eventId)).toBe(false);
    await a.mark(eventId);
    await a.mark(eventId);
    expect(await a.has(eventId)).toBe(true);
    expect(await b.has(eventId)).toBe(false);
});
