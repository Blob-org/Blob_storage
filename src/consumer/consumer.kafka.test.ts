import { expect, test } from "bun:test";
import {
    Consumer,
    Producer,
    stringDeserializers,
    stringSerializers,
} from "@platformatic/kafka";
import { ensureTopics } from "../broker";
import { createLogger } from "../log";
import { createMemoryMetadata } from "../metadata";
import { createMemoryStore, fileKey } from "../storage";
import { checksumHandler } from "./checksum";
import { consumeWithRetries, topicsFor } from "./kafka";
import { createMemoryProcessedEvents, createRunner } from "./runner";

// Runs against a real broker when TEST_KAFKA_BROKERS is set (CI starts
// one); skipped otherwise.
const brokers = process.env.TEST_KAFKA_BROKERS?.split(",");
const kafkaTest = brokers ? test : test.skip;

async function until(check: () => boolean, ms = 30_000) {
    const deadline = Date.now() + ms;
    while (!check()) {
        if (Date.now() > deadline) throw new Error("timed out");
        await Bun.sleep(100);
    }
}

kafkaTest(
    "verifies files, retries a failure and dead-letters a malformed event",
    async () => {
        if (!brokers) return;
        // Topics of their own, so earlier runs don't get in the way.
        const topic = `file.uploaded.test-${crypto.randomUUID()}`;
        const group = `checksum-test-${crypto.randomUUID()}`;
        const topics = topicsFor(topic, group);
        await ensureTopics({ brokers, topics: [topic], partitions: 1 });

        const store = createMemoryStore();
        const metadata = createMemoryMetadata();
        const bytes = new TextEncoder().encode("hello");
        const ids = [crypto.randomUUID(), crypto.randomUUID()];
        for (const id of ids) {
            await store.put(fileKey("u1", id), bytes, { type: "text/plain" });
            await metadata.insertFile(
                {
                    id,
                    ownerId: "u1",
                    name: "a.txt",
                    size: bytes.byteLength,
                    type: "text/plain",
                    sha256: new Bun.CryptoHasher("sha256")
                        .update(bytes)
                        .digest("hex"),
                    createdAt: new Date().toISOString(),
                    status: "processing",
                },
                "req-1",
            );
        }
        // The second file's first read fails, so it has to go round the
        // retry topic.
        const readBytes = store.readBytes;
        let failed = false;
        store.readBytes = async (key) => {
            if (key === fileKey("u1", ids[1] as string) && !failed) {
                failed = true;
                throw new Error("S3 blip");
            }
            return readBytes(key);
        };

        const run = createRunner({
            name: group,
            processed: createMemoryProcessedEvents(),
            handler: checksumHandler({ store, metadata }),
            log: createLogger({ service: "test", level: "error" }),
        });
        const controller = new AbortController();
        const consuming = consumeWithRetries({
            brokers,
            topic,
            group,
            process: run,
            log: createLogger({ service: "test", level: "error" }),
            signal: controller.signal,
        });

        const producer = new Producer({
            clientId: "blob-test",
            bootstrapBrokers: brokers,
            serializers: stringSerializers,
        });
        const messages = [...metadata.outbox].map((event) => ({
            topic,
            key: String(event.payload.fileId),
            value: JSON.stringify(event.payload),
        }));
        // Sent twice: the repeat must be skipped, not re-run.
        messages.push(...messages, { topic, key: "x", value: "not json" });
        await producer.send({ messages });
        await producer.close();

        const statuses = () => ids.map((id) => metadata.files.get(id)?.status);
        try {
            await until(() => statuses().every((s) => s === "ready"));
            expect(failed).toBe(true);
        } finally {
            controller.abort();
            await consuming;
        }

        const dlq = new Consumer({
            groupId: `test-${crypto.randomUUID()}`,
            clientId: "blob-test",
            bootstrapBrokers: brokers,
            deserializers: stringDeserializers,
        });
        const stream = await dlq.consume({
            topics: [topics.deadLetter],
            mode: "earliest",
        });
        try {
            for await (const message of stream) {
                expect(message.value).toBe("not json");
                expect(message.headers.get("source-topic")).toBe(topic);
                break;
            }
        } finally {
            await stream.close();
            await dlq.close(true);
        }
    },
    60_000,
);
