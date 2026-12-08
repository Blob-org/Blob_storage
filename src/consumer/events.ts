// The file.uploaded event as Blob_storage publishes it (ADR 0010). The body
// is flat JSON; `type` is the file's MIME type, not the event name, which
// travels as the broker's routing key.
export type FileUploaded = {
    eventId: string;
    fileId: string;
    ownerId: string;
    name: string;
    size: number;
    type: string;
    sha256: string;
    createdAt: string;
    requestId?: string;
};

const isString = (value: unknown): value is string =>
    typeof value === "string" && value.length > 0;

// Throws on anything that isn't a well-formed file.uploaded body. Callers
// dead-letter such messages straight away: retrying can't fix them.
export function parseFileUploaded(body: string): FileUploaded {
    let value: unknown;
    try {
        value = JSON.parse(body);
    } catch {
        throw new InvalidEvent("body is not JSON");
    }
    if (typeof value !== "object" || value === null) {
        throw new InvalidEvent("body is not an object");
    }
    const event = value as Record<string, unknown>;
    for (const field of [
        "eventId",
        "fileId",
        "ownerId",
        "type",
        "sha256",
        "createdAt",
    ]) {
        if (!isString(event[field])) {
            throw new InvalidEvent(`missing or empty "${field}"`);
        }
    }
    if (!/^[0-9a-f-]{36}$/.test(event.fileId as string)) {
        throw new InvalidEvent('"fileId" is not a UUID');
    }
    if (typeof event.name !== "string") {
        throw new InvalidEvent('missing "name"');
    }
    if (!Number.isSafeInteger(event.size) || (event.size as number) < 0) {
        throw new InvalidEvent('"size" is not a byte count');
    }
    if (!/^[0-9a-f]{64}$/.test(event.sha256 as string)) {
        throw new InvalidEvent('"sha256" is not a hex SHA-256 digest');
    }
    if (event.requestId !== undefined && typeof event.requestId !== "string") {
        throw new InvalidEvent('"requestId" is not a string');
    }
    return event as FileUploaded;
}

export class InvalidEvent extends Error {
    override name = "InvalidEvent";
}
