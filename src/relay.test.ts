import { expect, test } from "bun:test";
import { messageFor } from "./broker";
import { createLogger } from "./log";
import {
    createMemoryMetadata,
    type FileRecord,
    type OutboxEvent,
} from "./metadata";
import { retryDelayMs, startRelay } from "./relay";

const record = (id = crypto.randomUUID()): FileRecord => ({
    id,
    ownerId: "user-1",
    name: "a.txt",
    size: 3,
    type: "text/plain",
    sha256: "ab".repeat(32),
    createdAt: new Date().toISOString(),
    status: "processing",
});

function logs() {
    const raw: string[] = [];
    const log = createLogger({
        service: "blob-relay",
        level: "debug",
        write: (line) => raw.push(line),
    });
    const find = (message: string) =>
        raw
            .map((line) => JSON.parse(line))
            .filter((l) => l.message === message);
    return { log, find };
}

const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
    expect(check()).toBe(true);
};

test("insertFile queues a file.uploaded event with the ADR 0010 payload", async () => {
    const metadata = createMemoryMetadata();
    const file = record();
    await metadata.insertFile(file, "req-1");

    expect(metadata.outbox).toHaveLength(1);
    const [event] = metadata.outbox;
    expect(event?.type).toBe("file.uploaded");
    expect(event?.requestId).toBe("req-1");
    expect(event?.payload).toEqual({
        eventId: event?.id,
        fileId: file.id,
        ownerId: file.ownerId,
        name: file.name,
        size: file.size,
        type: file.type,
        sha256: file.sha256,
        createdAt: file.createdAt,
        requestId: "req-1",
    });
});

test("Kafka messages are keyed by file id and carry event and request ids", () => {
    const event: OutboxEvent = {
        id: "e1",
        type: "file.uploaded",
        payload: { eventId: "e1", fileId: "f1" },
        requestId: "r1",
        attempts: 0,
    };
    expect(messageFor(event)).toEqual({
        topic: "file.uploaded",
        key: "f1",
        value: JSON.stringify(event.payload),
        headers: {
            "event-id": "e1",
            "event-type": "file.uploaded",
            "request-id": "r1",
        },
    });
});

test("the relay publishes queued events and removes them", async () => {
    const metadata = createMemoryMetadata();
    await metadata.insertFile(record(), "req-1");
    await metadata.insertFile(record(), "req-2");
    const sent: OutboxEvent[] = [];
    const { log, find } = logs();

    const relay = startRelay({
        outbox: metadata,
        publish: async (event) => {
            sent.push(event);
        },
        log,
        intervalMs: 5,
    });
    await until(() => metadata.outbox.length === 0);
    await relay.stop();

    expect(sent.map((event) => event.requestId)).toEqual(["req-1", "req-2"]);
    expect(find("event published")).toMatchObject([
        { eventType: "file.uploaded", requestId: "req-1" },
        { eventType: "file.uploaded", requestId: "req-2" },
    ]);
});

test("a refused event stays queued and is retried with backoff", async () => {
    const metadata = createMemoryMetadata();
    await metadata.insertFile(record(), "req-1");
    const { log, find } = logs();

    let calls = 0;
    const relay = startRelay({
        outbox: metadata,
        publish: async () => {
            calls++;
            throw new Error("broker down");
        },
        log,
        intervalMs: 5,
    });
    await until(() => calls >= 1);
    await Bun.sleep(50);
    await relay.stop();

    // Backed off for a second, so no second attempt within 50 ms.
    expect(calls).toBe(1);
    expect(metadata.outbox).toHaveLength(1);
    expect(metadata.outbox[0]).toMatchObject({
        attempts: 1,
        error: "Error: broker down",
    });
    expect(metadata.outbox[0]?.nextAttemptAt).toBeGreaterThan(Date.now());
    expect(find("event publish failed")).toMatchObject([
        { level: "warn", requestId: "req-1", attempts: 1 },
    ]);
});

test("the relay keeps running when the outbox can't be read", async () => {
    const metadata = createMemoryMetadata();
    const { log, find } = logs();
    let drains = 0;
    const relay = startRelay({
        outbox: {
            drain: async () => {
                drains++;
                throw new Error("db down");
            },
        },
        publish: async () => {},
        log,
        intervalMs: 5,
    });
    await until(() => drains >= 2);
    await relay.stop();
    expect(find("outbox drain failed")[0]).toMatchObject({
        level: "error",
        error: "Error: db down",
    });
    expect(metadata.outbox).toHaveLength(0);
});

test("retry delay doubles from one second up to five minutes", () => {
    expect([1, 2, 3, 10, 20].map(retryDelayMs)).toEqual([
        1000, 2000, 4000, 300_000, 300_000,
    ]);
});
