// Checksum consumer: verifies each uploaded file against the size and
// SHA-256 in its file.uploaded event and settles its status. Runs as its
// own process (compose service "checksum"): `bun src/consumer/main.ts`.
import { SQL } from "bun";
import { storeFromEnv } from "../app";
import { createLogger } from "../log";
import { checksumHandler } from "./checksum";
import { consumeWithRetries } from "./kafka";
import {
    consumerSchema,
    postgresProcessedEvents,
    postgresStatusStore,
} from "./postgres";
import { createRunner } from "./runner";

const GROUP = "blob-checksum";

const log = createLogger({ service: "blob-checksum" });
const brokers = (process.env.KAFKA_BROKERS ?? "localhost:9094")
    .split(",")
    .map((broker) => broker.trim())
    .filter(Boolean);
if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set (see README).");
}
const sql = new SQL(process.env.DATABASE_URL);
await sql.unsafe(consumerSchema);

const handle = createRunner({
    name: GROUP,
    processed: postgresProcessedEvents(sql, GROUP),
    handler: checksumHandler({
        store: storeFromEnv(),
        statuses: postgresStatusStore(sql),
    }),
    log,
    maxAttempts: Number(process.env.CHECKSUM_MAX_ATTEMPTS) || 5,
});

const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => controller.abort());
}

try {
    await consumeWithRetries({
        brokers,
        topic: "file.uploaded",
        group: GROUP,
        process: handle,
        log,
        signal: controller.signal,
    });
    log.info("consumer stopped");
} catch (error) {
    // Uncommitted messages are handled again after the restart.
    log.error("consumer crashed", { error: String(error) });
    process.exitCode = 1;
} finally {
    await sql.close();
}
