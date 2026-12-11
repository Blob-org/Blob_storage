// One-off: copies file records written before Postgres (the `<key>.json`
// objects in S3) into the files table. Queues no events: these uploads
// happened before there were any consumers. Safe to run more than once.
//
//   DATABASE_URL=... S3_BUCKET=... bun scripts/backfill-records.ts
import { S3Client } from "bun";
import { type FileRecord, metadataFromEnv, migrate } from "../src/metadata";
import { createS3Store } from "../src/storage";

const store = createS3Store(new S3Client());
const { sql } = metadataFromEnv();
await migrate(sql);

let copied = 0;
let skipped = 0;
for (const key of await store.list("files/")) {
    if (!key.endsWith(".json")) continue;
    const record = await store.readJson<FileRecord>(key);
    // A record without its bytes is from a half-finished delete: leave it.
    if (!record || !(await new S3Client().file(key.slice(0, -5)).exists())) {
        skipped++;
        continue;
    }
    const rows = await sql`
        INSERT INTO files (id, owner_id, name, size, type, sha256, created_at)
        VALUES (${record.id}, ${record.ownerId}, ${record.name}, ${record.size},
                ${record.type}, ${record.sha256}, ${record.createdAt})
        ON CONFLICT (id) DO NOTHING
        RETURNING id`;
    if (rows.length > 0) copied++;
    else skipped++;
}
console.log(JSON.stringify({ copied, skipped }));
await sql.close();
