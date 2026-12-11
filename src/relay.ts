import {
    brokersFromEnv,
    createKafkaPublisher,
    ensureTopics,
    type Publish,
} from "./broker";
import { createLogger, type Logger } from "./log";
import { metadataFromEnv, migrate, type Outbox } from "./metadata";

// Exponential backoff for an event the broker refused: 1s, 2s, 4s ... 5 min.
export const retryDelayMs = (attempts: number) =>
    Math.min(1000 * 2 ** (attempts - 1), 5 * 60 * 1000);

// Moves events from the outbox to the broker. Polls every `intervalMs` while
// the outbox is empty and drains back to back while it has a backlog. Runs
// as its own process (see compose.yaml); several copies can run at once.
export function startRelay({
    outbox,
    publish,
    log,
    intervalMs = 500,
    batchSize = 100,
}: {
    outbox: Outbox;
    publish: Publish;
    log: Logger;
    intervalMs?: number;
    batchSize?: number;
}) {
    let stopped = false;
    let wake: (() => void) | undefined;
    const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, ms);
            wake = () => {
                clearTimeout(timer);
                resolve();
            };
        });

    const sendOne: Publish = async (event) => {
        try {
            await publish(event);
        } catch (error) {
            log.warn("event publish failed", {
                eventId: event.id,
                eventType: event.type,
                requestId: event.requestId,
                attempts: event.attempts + 1,
                error: String(error),
            });
            throw error;
        }
        log.info("event published", {
            eventId: event.id,
            eventType: event.type,
            requestId: event.requestId,
        });
    };

    async function loop() {
        while (!stopped) {
            let result = { published: 0, failed: 0 };
            try {
                result = await outbox.drain(batchSize, sendOne, retryDelayMs);
            } catch (error) {
                log.error("outbox drain failed", { error: String(error) });
            }
            const full = result.published + result.failed >= batchSize;
            // A full batch of successes means there may be more waiting.
            if (!(full && result.failed === 0)) await sleep(intervalMs);
        }
    }

    const done = loop();
    return {
        async stop() {
            stopped = true;
            wake?.();
            await done;
        },
    };
}

if (import.meta.main) {
    const log = createLogger({ service: "blob-relay" });
    const { sql, metadata } = metadataFromEnv();
    const brokers = brokersFromEnv();
    await migrate(sql);
    await ensureTopics({ brokers, topics: ["file.uploaded"] });
    const publisher = createKafkaPublisher({ brokers });
    const relay = startRelay({
        outbox: metadata,
        publish: publisher.publish,
        log,
    });
    log.info("relay started", { brokers });

    const shutdown = async () => {
        log.info("relay stopping");
        await relay.stop();
        await publisher.close();
        await sql.close();
        process.exit(0);
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
}
