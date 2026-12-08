import { expect, test } from "bun:test";
import type { Message } from "@platformatic/kafka";
import { createLogger } from "../log";
import {
    createMemoryMetadata,
    type FileRecord,
    type FileUploaded,
} from "../metadata";
import { createMemoryStore, fileKey } from "../storage";
import { checksumHandler } from "./checksum";
import { parseFileUploaded } from "./events";
import { retryDelayMs, toDelivery, topicsFor, waitFor } from "./kafka";
import {
    createMemoryProcessedEvents,
    createRunner,
    type Delivery,
    type Handler,
} from "./runner";

const FILE_ID = "6f1f8e8e-5b1a-4c55-9d0e-1a2b3c4d5e6f";
const OWNER = "user-1";
const BYTES = new TextEncoder().encode("hello, world");
const SHA256 = new Bun.CryptoHasher("sha256").update(BYTES).digest("hex");

function eventBody(overrides: Partial<FileUploaded> = {}) {
    const event: FileUploaded = {
        eventId: "evt-1",
        fileId: FILE_ID,
        ownerId: OWNER,
        name: "hello.txt",
        size: BYTES.byteLength,
        type: "text/plain",
        sha256: SHA256,
        createdAt: "2026-12-08T00:00:00.000Z",
        requestId: "req-1",
        ...overrides,
    };
    return JSON.stringify(event);
}

function record(): FileRecord {
    return {
        id: FILE_ID,
        ownerId: OWNER,
        name: "hello.txt",
        size: BYTES.byteLength,
        type: "text/plain",
        sha256: SHA256,
        createdAt: "2026-12-08T00:00:00.000Z",
        status: "processing",
    };
}

type Outcome = "ack" | "retry" | "deadLetter";

function delivery(body: string, attempt = 1) {
    const outcomes: { outcome: Outcome; reason?: string }[] = [];
    const d: Delivery & { outcomes: typeof outcomes } = {
        id: `msg-${attempt}`,
        body,
        attempt,
        outcomes,
        async ack() {
            outcomes.push({ outcome: "ack" });
        },
        async retry(reason) {
            outcomes.push({ outcome: "retry", reason });
        },
        async deadLetter(reason) {
            outcomes.push({ outcome: "deadLetter", reason });
        },
    };
    return d;
}

function logs() {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger({
        service: "test",
        level: "debug",
        write: (line) => lines.push(JSON.parse(line)),
    });
    return { log, lines };
}

async function setup({ bytes = BYTES }: { bytes?: Uint8Array } = {}) {
    const store = createMemoryStore();
    await store.put(fileKey(OWNER, FILE_ID), bytes, { type: "text/plain" });
    const metadata = createMemoryMetadata();
    await metadata.insertFile(record(), "req-1");
    const processed = createMemoryProcessedEvents();
    const { log, lines } = logs();
    const run = createRunner({
        name: "blob-checksum",
        processed,
        handler: checksumHandler({ store, metadata }),
        log,
        maxAttempts: 3,
    });
    const status = () => {
        const file = metadata.files.get(FILE_ID);
        return file && { status: file.status, reason: file.statusReason };
    };
    return { store, metadata, processed, lines, run, status };
}

test("marks a file ready when its bytes match the event", async () => {
    const { run, status, processed, lines } = await setup();
    const d = delivery(eventBody());

    await run(d);

    expect(status()).toEqual({ status: "ready", reason: undefined });
    expect(d.outcomes).toEqual([{ outcome: "ack" }]);
    expect(processed.ids.has("evt-1")).toBe(true);
    const verified = lines.find((line) => line.message === "file verified");
    expect(verified).toMatchObject({
        consumer: "blob-checksum",
        eventId: "evt-1",
        requestId: "req-1",
        fileId: FILE_ID,
    });
});

test("marks a file rejected when its bytes don't match", async () => {
    const { run, status } = await setup({
        bytes: new TextEncoder().encode("hello, w0rld"),
    });
    const d = delivery(eventBody());

    await run(d);

    expect(status()).toEqual({
        status: "rejected",
        reason: "checksum mismatch",
    });
    expect(d.outcomes).toEqual([{ outcome: "ack" }]);
});

test("rejects on a size mismatch", async () => {
    const { run, status } = await setup();
    await run(delivery(eventBody({ size: BYTES.byteLength + 1 })));
    expect(status()?.reason).toBe("size mismatch");
});

test("skips a repeat delivery of the same event", async () => {
    const { run, metadata, processed, lines, status } = await setup();
    await run(delivery(eventBody()));
    // Put the file back in processing so a second run would visibly
    // change it.
    metadata.files.set(FILE_ID, record());

    const repeat = delivery(eventBody(), 2);
    await run(repeat);

    expect(repeat.outcomes).toEqual([{ outcome: "ack" }]);
    expect(status()?.status).toBe("processing");
    expect(processed.ids.size).toBe(1);
    expect(lines.some((l) => l.message === "duplicate event skipped")).toBe(
        true,
    );
});

test("never overwrites a settled status", async () => {
    const { run, metadata, status } = await setup();
    await metadata.settleStatus(OWNER, FILE_ID, "rejected", "earlier");

    await run(delivery(eventBody()));

    expect(status()).toEqual({ status: "rejected", reason: "earlier" });
});

test("acks without a status change when the file was deleted", async () => {
    const { run, store, status, processed } = await setup();
    await store.remove(fileKey(OWNER, FILE_ID));
    const d = delivery(eventBody());

    await run(d);

    expect(d.outcomes).toEqual([{ outcome: "ack" }]);
    expect(status()?.status).toBe("processing");
    expect(processed.ids.has("evt-1")).toBe(true);
});

test("retries a failing event, then dead-letters it after maxAttempts", async () => {
    const { run, store, status, processed } = await setup();
    store.readBytes = async () => {
        throw new Error("S3 down");
    };

    const first = delivery(eventBody(), 1);
    await run(first);
    expect(first.outcomes).toEqual([
        { outcome: "retry", reason: "Error: S3 down" },
    ]);

    const last = delivery(eventBody(), 3);
    await run(last);
    expect(last.outcomes).toEqual([
        { outcome: "deadLetter", reason: "Error: S3 down" },
    ]);
    expect(status()?.status).toBe("processing");
    expect(processed.ids.size).toBe(0);
});

test("dead-letters a malformed event at once", async () => {
    const { run } = await setup();
    for (const body of [
        "not json",
        eventBody({ sha256: "abc" }),
        eventBody({ fileId: "../etc" }),
        JSON.stringify({ eventId: "evt-2" }),
    ]) {
        const d = delivery(body);
        await run(d);
        expect(d.outcomes.map((o) => o.outcome)).toEqual(["deadLetter"]);
    }
});

test("lets broker or database errors escape without an outcome", async () => {
    const processed = createMemoryProcessedEvents();
    processed.has = async () => {
        throw new Error("db down");
    };
    const handler: Handler<FileUploaded> = {
        parse: parseFileUploaded,
        eventId: (e) => e.eventId,
        requestId: (e) => e.requestId,
        handle: async () => {},
    };
    const run = createRunner({
        name: "t",
        processed,
        handler,
        log: logs().log,
    });
    const d = delivery(eventBody());

    await expect(run(d)).rejects.toThrow("db down");
    expect(d.outcomes).toEqual([]);
});

function kafkaMessage(headers: Record<string, string> = {}) {
    const commits: number[] = [];
    const message = {
        topic: "file.uploaded",
        partition: 2,
        offset: 41n,
        key: FILE_ID,
        value: eventBody(),
        headers: new Map(Object.entries({ "event-id": "evt-1", ...headers })),
        commit: async () => {
            commits.push(1);
        },
    } as unknown as Message<string, string, string, string>;
    return { message, commits };
}

test("Kafka retries copy the message to the retry topic, then commit", async () => {
    const topics = topicsFor("file.uploaded", "blob-checksum");
    const sent: { topic: string; headers: Record<string, string> }[] = [];
    const { message, commits } = kafkaMessage({ attempt: "2" });
    const d = toDelivery(
        message,
        topics,
        async (m) => {
            expect(commits).toHaveLength(0);
            sent.push(m);
        },
        () => 1_000,
    );

    expect(d.attempt).toBe(2);
    await d.retry("Error: S3 down");

    expect(sent).toHaveLength(1);
    expect(sent[0]?.topic).toBe("file.uploaded.blob-checksum.retry");
    expect(sent[0]?.headers).toMatchObject({
        "event-id": "evt-1",
        attempt: "3",
        "retry-at": String(1_000 + retryDelayMs(2)),
        "last-error": "Error: S3 down",
    });
    expect(commits).toHaveLength(1);
});

test("Kafka dead letters record where the message came from", async () => {
    const topics = topicsFor("file.uploaded", "blob-checksum");
    const sent: { topic: string; headers: Record<string, string> }[] = [];
    const { message, commits } = kafkaMessage();
    const d = toDelivery(message, topics, async (m) => {
        sent.push(m);
    });

    expect(d.attempt).toBe(1);
    await d.deadLetter("bad");

    expect(sent[0]?.topic).toBe("file.uploaded.blob-checksum.dlq");
    expect(sent[0]?.headers).toMatchObject({
        "dead-letter-reason": "bad",
        "source-topic": "file.uploaded",
        "source-partition": "2",
        "source-offset": "41",
    });
    expect(commits).toHaveLength(1);
});

test("A failed copy leaves the Kafka message uncommitted", async () => {
    const topics = topicsFor("file.uploaded", "blob-checksum");
    const { message, commits } = kafkaMessage();
    const d = toDelivery(message, topics, async () => {
        throw new Error("broker down");
    });

    await expect(d.retry("x")).rejects.toThrow("broker down");
    expect(commits).toHaveLength(0);
});

test("retry delays back off and are honoured", () => {
    expect([1, 2, 3, 10].map(retryDelayMs)).toEqual([
        1_000, 2_000, 4_000, 60_000,
    ]);
    const { message } = kafkaMessage({ "retry-at": "5000" });
    expect(waitFor(message, 3_000)).toBe(2_000);
    expect(waitFor(message, 9_000)).toBe(0);
    expect(waitFor(kafkaMessage().message, 0)).toBe(0);
});
