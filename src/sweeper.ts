import type { Logger } from "./log";
import type { MetadataStore, UploadStore } from "./metadata";
import type { MultipartStore } from "./multipart";
import { fileKey } from "./storage";

// Expires multipart uploads left open past their expiresAt (ADR 0012), so
// their stored parts stop costing money. Each one is handled under its row
// lock, so several service instances can sweep at once, and a Complete in
// flight either finishes first or gets 410. An S3 lifecycle rule that
// aborts incomplete uploads after 2 days is the backstop.
export async function sweepExpiredUploads({
    metadata,
    multipart,
    log,
    batch = 100,
}: {
    metadata: MetadataStore & UploadStore;
    multipart: MultipartStore;
    log: Logger;
    batch?: number;
}) {
    let expired = 0;
    const due = await metadata.listExpiredUploads(batch);
    for (const { id, ownerId } of due) {
        try {
            await metadata.lockUpload(ownerId, id, async (upload, tx) => {
                // Completed or aborted since it was listed.
                if (upload?.status !== "open") return;
                if (upload.expiresAt > new Date().toISOString()) return;
                const key = fileKey(ownerId, upload.fileId);
                const parts = await multipart.listParts(key, upload.s3UploadId);
                if (parts) {
                    await multipart.abort(key, upload.s3UploadId);
                } else if (!(await metadata.getFile(ownerId, upload.fileId))) {
                    // S3 joined the parts but the record was never written,
                    // and the client never retried: the object is orphaned.
                    await multipart.remove(key);
                }
                await tx.setStatus("expired");
                expired++;
            });
        } catch (error) {
            // Left open, so the next sweep tries again.
            log.error("upload sweep failed", {
                uploadId: id,
                error: String(error),
            });
        }
    }
    if (expired > 0) log.info("uploads expired", { count: expired });
    return expired;
}

// Sweeps every `intervalMs`, one sweep at a time. Returns a stop function.
export function startSweeper(
    options: Parameters<typeof sweepExpiredUploads>[0] & { intervalMs: number },
) {
    let running = false;
    const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try {
            await sweepExpiredUploads(options);
        } catch (error) {
            options.log.error("upload sweep failed", { error: String(error) });
        } finally {
            running = false;
        }
    }, options.intervalMs);
    return () => clearInterval(timer);
}
