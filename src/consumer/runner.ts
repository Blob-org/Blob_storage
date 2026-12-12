import type { Logger } from "../log";

// One delivery of a message, whichever broker it came from. `attempt`
// counts this one, so it is 1 the first time a message is handled.
//
// Exactly one of ack, retry or deadLetter is called per delivery. If one of
// them throws, the message's offset is not committed, the consumer stops,
// and the message is handled again after a restart.
export type Delivery = {
    id: string;
    body: string;
    attempt: number;
    // Done with it: commit past it.
    ack(): Promise<void>;
    // Try again later, as attempt + 1.
    retry(error: string): Promise<void>;
    // Park it on the dead-letter topic; it is not retried.
    deadLetter(reason: string): Promise<void>;
};

// The processed-event table: one row per (consumer, eventId) that has
// finished. A repeat delivery of a finished event is acked and skipped.
export type ProcessedEvents = {
    has(eventId: string): Promise<boolean>;
    mark(eventId: string): Promise<void>;
};

// Thrown by a handler when retrying won't help, such as a file whose bytes
// no longer match. The message goes straight to the dead-letter topic.
export class PermanentFailure extends Error {
    override name = "PermanentFailure";
}

export type Handler<E> = {
    // Throw to dead-letter a message that isn't a valid event.
    parse(body: string): E;
    eventId(event: E): string;
    requestId(event: E): string | undefined;
    handle(event: E, log: Logger): Promise<void>;
};

function withFields(log: Logger, fields: Record<string, unknown>): Logger {
    return {
        debug: (m, f) => log.debug(m, { ...fields, ...f }),
        info: (m, f) => log.info(m, { ...fields, ...f }),
        warn: (m, f) => log.warn(m, { ...fields, ...f }),
        error: (m, f) => log.error(m, { ...fields, ...f }),
    };
}

// Handles deliveries one at a time: skips events already processed, runs
// the handler, retries failures up to `maxAttempts`, then dead-letters.
export function createRunner<E>({
    name,
    processed,
    handler,
    log,
    maxAttempts = 5,
}: {
    name: string;
    processed: ProcessedEvents;
    handler: Handler<E>;
    log: Logger;
    maxAttempts?: number;
}) {
    return async function process(delivery: Delivery): Promise<void> {
        let event: E;
        try {
            event = handler.parse(delivery.body);
        } catch (error) {
            await delivery.deadLetter(String(error));
            log.error("event dead-lettered", {
                consumer: name,
                messageId: delivery.id,
                attempt: delivery.attempt,
                reason: String(error),
            });
            return;
        }

        const eventId = handler.eventId(event);
        const requestId = handler.requestId(event);
        const eventLog = withFields(log, {
            consumer: name,
            eventId,
            ...(requestId ? { requestId } : {}),
        });

        if (await processed.has(eventId)) {
            await delivery.ack();
            eventLog.info("duplicate event skipped", {
                attempt: delivery.attempt,
            });
            return;
        }

        try {
            await handler.handle(event, eventLog);
        } catch (error) {
            const reason = String(error);
            if (
                error instanceof PermanentFailure ||
                delivery.attempt >= maxAttempts
            ) {
                await delivery.deadLetter(reason);
                eventLog.error("event dead-lettered", {
                    attempt: delivery.attempt,
                    reason,
                });
            } else {
                await delivery.retry(reason);
                eventLog.warn("event failed, will retry", {
                    attempt: delivery.attempt,
                    error: reason,
                });
            }
            return;
        }

        // Marked before the ack: a crash in between redelivers the event,
        // and the mark turns that repeat into a skip.
        await processed.mark(eventId);
        await delivery.ack();
        eventLog.info("event processed", { attempt: delivery.attempt });
    };
}

export function createMemoryProcessedEvents() {
    const ids = new Set<string>();
    const table: ProcessedEvents & { ids: Set<string> } = {
        ids,
        async has(eventId) {
            return ids.has(eventId);
        },
        async mark(eventId) {
            ids.add(eventId);
        },
    };
    return table;
}
