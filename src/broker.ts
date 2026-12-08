import {
    Admin,
    ProduceAcks,
    Producer,
    stringSerializers,
} from "@platformatic/kafka";
import type { OutboxEvent } from "./metadata";

// Sends one event and resolves once Kafka has it on every in-sync replica.
export type Publish = (event: OutboxEvent) => Promise<void>;

export type KafkaPublisher = { publish: Publish; close(): Promise<void> };

// Every event type is its own topic, keyed by the file id, so all events for
// one file land on the same partition in order. Consumers dedupe on the
// event-id header (or the payload's eventId): delivery is at-least-once.
export function topicFor(event: OutboxEvent) {
    return event.type;
}

export function messageFor(event: OutboxEvent) {
    return {
        topic: topicFor(event),
        key: String(event.payload.fileId ?? event.id),
        value: JSON.stringify(event.payload),
        headers: {
            "event-id": event.id,
            "event-type": event.type,
            "request-id": event.requestId,
        },
    };
}

export function createKafkaPublisher({
    brokers,
    clientId = "blob-relay",
}: {
    brokers: string[];
    clientId?: string;
}): KafkaPublisher {
    // Idempotent with acks=all: the producer's own retries never duplicate
    // a message. A relay that crashes before marking an event sent still
    // sends it again on restart, which consumers handle via eventId.
    const producer = new Producer({
        clientId,
        bootstrapBrokers: brokers,
        serializers: stringSerializers,
        idempotent: true,
        acks: ProduceAcks.ALL,
        autocreateTopics: false,
    });
    return {
        async publish(event) {
            await producer.send({ messages: [messageFor(event)] });
        },
        close: () => producer.close(),
    };
}

// Creates the topics the relay writes to, if they don't exist yet. On AWS
// (MSK) topics would normally be created by infrastructure code instead.
export async function ensureTopics({
    brokers,
    topics,
    partitions = 3,
    replicas = 1,
}: {
    brokers: string[];
    topics: string[];
    partitions?: number;
    replicas?: number;
}) {
    const admin = new Admin({
        clientId: "blob-relay-admin",
        bootstrapBrokers: brokers,
    });
    try {
        const existing = new Set(await admin.listTopics());
        const missing = topics.filter((topic) => !existing.has(topic));
        if (missing.length > 0) {
            await admin.createTopics({ topics: missing, partitions, replicas });
        }
    } finally {
        await admin.close();
    }
}

export function brokersFromEnv() {
    const brokers = (process.env.KAFKA_BROKERS ?? "")
        .split(",")
        .map((broker) => broker.trim())
        .filter(Boolean);
    if (brokers.length === 0) {
        throw new Error(
            "KAFKA_BROKERS is not set. List the Kafka bootstrap servers (see README).",
        );
    }
    return brokers;
}
