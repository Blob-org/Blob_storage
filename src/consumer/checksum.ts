import { type FileStore, fileKey } from "../storage";
import { type FileUploaded, parseFileUploaded } from "./events";
import type { Handler } from "./runner";

export type FileStatus = "processing" | "ready" | "rejected";

// Where a file's status lives. `set` only moves a file out of
// "processing", so a repeat or late event never undoes a final status.
// Returns false when there is no such file in "processing" (deleted, or
// already settled).
export type FileStatusStore = {
    settle(
        ownerId: string,
        fileId: string,
        status: Exclude<FileStatus, "processing">,
        reason?: string,
    ): Promise<boolean>;
};

// Re-reads the stored bytes and checks them against the size and SHA-256
// taken at upload. A match marks the file ready, a mismatch rejected. Both
// are normal outcomes, not failures; only storage or database errors are
// retried.
export function checksumHandler({
    store,
    statuses,
}: {
    store: FileStore;
    statuses: FileStatusStore;
}): Handler<FileUploaded> {
    return {
        parse: parseFileUploaded,
        eventId: (event) => event.eventId,
        requestId: (event) => event.requestId,
        async handle(event, log) {
            const fields = { fileId: event.fileId, userId: event.ownerId };
            const bytes = await store.readBytes(
                fileKey(event.ownerId, event.fileId),
            );
            if (!bytes) {
                // Deleted before we got to it. Nothing left to check.
                log.info("file gone before checksum", fields);
                return;
            }

            const sha256 = new Bun.CryptoHasher("sha256")
                .update(bytes)
                .digest("hex");
            let reason: string | undefined;
            if (bytes.byteLength !== event.size) {
                reason = "size mismatch";
            } else if (sha256 !== event.sha256) {
                reason = "checksum mismatch";
            }
            const status = reason ? "rejected" : "ready";
            const settled = await statuses.settle(
                event.ownerId,
                event.fileId,
                status,
                reason,
            );
            if (reason) {
                log.warn("file rejected", {
                    ...fields,
                    reason,
                    size: bytes.byteLength,
                });
            } else {
                log.info("file verified", { ...fields, settled });
            }
        },
    };
}

type MemoryFile = { status: FileStatus; reason?: string };

export function createMemoryStatusStore() {
    const files = new Map<string, MemoryFile>();
    const key = (ownerId: string, fileId: string) => `${ownerId}/${fileId}`;
    const statuses: FileStatusStore & {
        files: Map<string, MemoryFile>;
        add(ownerId: string, fileId: string): void;
    } = {
        files,
        add(ownerId, fileId) {
            files.set(key(ownerId, fileId), { status: "processing" });
        },
        async settle(ownerId, fileId, status, reason) {
            const file = files.get(key(ownerId, fileId));
            if (file?.status !== "processing") return false;
            files.set(key(ownerId, fileId), { status, reason });
            return true;
        },
    };
    return statuses;
}
