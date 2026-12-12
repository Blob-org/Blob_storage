import {
    Consumer,
    type Message,
    Producer,
    stringDeserializers,
    stringSerializers,
} from "@platformatic/kafka";
import { ensureTopics } from "../broker";
import type { Logger } from "../log";
import type { Delivery } from "./runner";

// Topics for one consumer group on one source topic. Retries go through a
// separate topic so a waiting message never holds up new ones.
export function topicsFor(topic: string, group: string) {
    return {
        source: topic,
        retry: `${topic}.${group}.retry`,
        deadLetter: `${topic}.${group}.dlq`,
    };
}

// 1s, 2s, 4s ... capped at a minute.
export const retryDelayMs = (attempt: number) =>
    Math.min(1000 * 2 ** (attempt - 1), 60_000);

type KafkaMessage = Message<string, string, string, string>;

type Send = (message: {
    topic: string;
    key?: string;
    value: string;
    headers: Record<string, string>;
}) => Promise<void>;

// Turns a Kafka message into a Delivery. Every outcome ends with a commit,
// after any retry or dead-letter copy has been acknowledged by Kafka, so a
// crash in between at worst handles the message twice.
export function toDelivery(
    message: KafkaMessage,
    topics: ReturnType<typeof topicsFor>,
    send: Send,
    now: () => number = Date.now,
): Delivery {
    const headers = Object.fromEntries(message.headers);
    const attempt = Number(headers.attempt) || 1;
    const commit = async () => {
        await message.commit();
    };
    const copy = (topic: string, extra: Record<string, string>) =>
        send({
            topic,
            key: message.key,
            value: message.value,
            headers: { ...headers, ...extra },
        });
    return {
        id: `${message.topic}/${message.partition}/${message.offset}`,
        body: message.value,
        attempt,
        ack: commit,
        async retry(error) {
            await copy(topics.retry, {
                attempt: String(attempt + 1),
                "retry-at": String(now() + retryDelayMs(attempt)),
                "last-error": error.slice(0, 500),
            });
            await commit();
        },
        async deadLetter(reason) {
            await copy(topics.deadLetter, {
                attempt: String(attempt),
                "dead-letter-reason": reason.slice(0, 500),
                "source-topic": message.topic,
                "source-partition": String(message.partition),
                "source-offset": String(message.offset),
            });
            await commit();
        },
    };
}

// How long a retry-topic message must still wait, in ms (0 when due).
export function waitFor(message: KafkaMessage, now: number): number {
    const retryAt = Number(message.headers.get("retry-at"));
    return Number.isFinite(retryAt) ? Math.max(0, retryAt - now) : 0;
}

// Consumes `topic` (and its retry topic) as `group` until `signal` aborts,
// handing each message to `process` one at a time. Rejects if processing
// or committing fails, so the caller can exit and restart from the last
// committed offset.
export async function consumeWithRetries({
    brokers,
    topic,
    group,
    process,
    log,
    signal,
}: {
    brokers: string[];
    topic: string;
    group: string;
    process: (delivery: Delivery) => Promise<void>;
    log: Logger;
    signal: AbortSignal;
}) {
    const topics = topicsFor(topic, group);
    const clientId = `blob-${group}`;

    await ensureTopics({ brokers, topics: Object.values(topics) });

    const producer = new Producer({
        clientId,
        bootstrapBrokers: brokers,
        serializers: stringSerializers,
        idempotent: true,
        acks: -1,
    });
    const send: Send = async (message) => {
        await producer.send({ messages: [message] });
    };

    // The retry topic gets its own group so that sleeping until a retry is
    // due doesn't stop new events.
    const consumers = [
        { topic: topics.source, groupId: group, delayed: false },
        { topic: topics.retry, groupId: `${group}-retry`, delayed: true },
    ].map(({ topic, groupId, delayed }) => ({
        topic,
        delayed,
        client: new Consumer({
            clientId,
            groupId,
            bootstrapBrokers: brokers,
            deserializers: stringDeserializers,
        }),
    }));

    const stop = new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
    );

    try {
        await Promise.all(
            consumers.map(async ({ topic, delayed, client }) => {
                const stream = await client.consume({
                    topics: [topic],
                    autocommit: false,
                    mode: "committed",
                    fallbackMode: "earliest",
                });
                // Leaving the loop early (break on abort) destroys the
                // stream with an AbortError, which close() and the stream's
                // "error" event then report. On shutdown that's expected.
                stream.on("error", (error) => {
                    if (!signal.aborted) {
                        log.error("consumer stream failed", {
                            topic,
                            error: String(error),
                        });
                    }
                });
                signal.addEventListener(
                    "abort",
                    () => {
                        stream.close().catch(() => {});
                    },
                    { once: true },
                );
                log.info("consumer started", { topic, group });
                try {
                    for await (const message of stream as AsyncIterable<KafkaMessage>) {
                        if (signal.aborted) break;
                        if (delayed) {
                            const wait = waitFor(message, Date.now());
                            if (wait > 0) {
                                await Promise.race([Bun.sleep(wait), stop]);
                                if (signal.aborted) break;
                            }
                        }
                        await process(toDelivery(message, topics, send));
                    }
                } catch (error) {
                    // Closing the stream on shutdown ends the iterator with
                    // an AbortError; that is a clean stop, not a crash.
                    if (!signal.aborted) throw error;
                }
            }),
        );
    } finally {
        await Promise.allSettled(consumers.map(({ client }) => client.close()));
        await producer.close();
    }
}
