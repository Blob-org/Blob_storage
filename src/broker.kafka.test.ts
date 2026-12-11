import { expect, test } from "bun:test";
import { Consumer, stringDeserializers } from "@platformatic/kafka";
import { createKafkaPublisher, ensureTopics } from "./broker";
import type { OutboxEvent } from "./metadata";

// Runs against a real broker when TEST_KAFKA_BROKERS is set (CI starts
// one); skipped otherwise.
const brokers = process.env.TEST_KAFKA_BROKERS?.split(",");
const kafkaTest = brokers ? test : test.skip;

kafkaTest(
    "a published event can be read back with its key and headers",
    async () => {
        if (!brokers) return;
        // A topic of its own, so earlier runs don't get in the way.
        const topic = `file.uploaded.test-${crypto.randomUUID()}`;
        await ensureTopics({ brokers, topics: [topic], partitions: 1 });
        const publisher = createKafkaPublisher({ brokers });
        const event: OutboxEvent = {
            id: crypto.randomUUID(),
            type: topic,
            payload: { fileId: "f1", sha256: "ab" },
            requestId: "req-1",
            attempts: 0,
        };
        await publisher.publish(event);
        await publisher.close();

        const consumer = new Consumer({
            groupId: `test-${crypto.randomUUID()}`,
            clientId: "blob-test",
            bootstrapBrokers: brokers,
            deserializers: stringDeserializers,
        });
        const stream = await consumer.consume({
            topics: [topic],
            mode: "earliest",
        });
        try {
            for await (const message of stream) {
                expect(message.key).toBe("f1");
                expect(JSON.parse(message.value)).toEqual(event.payload);
                expect(Object.fromEntries(message.headers)).toEqual({
                    "event-id": event.id,
                    "event-type": topic,
                    "request-id": "req-1",
                });
                break;
            }
        } finally {
            await stream.close();
            await consumer.close(true);
        }
    },
    30_000,
);
