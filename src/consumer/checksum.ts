import type { FileUploaded, MetadataStore } from "../metadata";
import { type FileStore, fileKey } from "../storage";
import { parseFileUploaded } from "./events";
import type { Handler } from "./runner";

// Re-reads the stored bytes and checks them against the size and SHA-256
// taken at upload. A match marks the file ready, a mismatch rejected. Both
// are normal outcomes, not failures; only storage or database errors are
// retried.
export function checksumHandler({
    store,
    metadata,
}: {
    store: FileStore;
    metadata: Pick<MetadataStore, "settleStatus">;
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
            const settled = await metadata.settleStatus(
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
