import { expect, test } from "bun:test";
import { S3Client } from "@aws-sdk/client-s3";
import { createS3Multipart } from "./multipart";

// Runs against a real S3 API when TEST_S3_ENDPOINT is set (CI starts
// S3Mock with a "blobs" bucket); skipped otherwise.
const endpoint = process.env.TEST_S3_ENDPOINT;
const s3Test = endpoint ? test : test.skip;

const MiB = 1024 * 1024;

function store() {
    const client = new S3Client({
        region: "us-east-1",
        endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId: "test", secretAccessKey: "test" },
    });
    return createS3Multipart({ client, bucket: "blobs" });
}

const put = (url: string, data: Uint8Array<ArrayBuffer>) =>
    fetch(url, { method: "PUT", body: data });

s3Test("a browser-style upload through presigned part URLs", async () => {
    const s3 = store();
    const key = `files/test/${crypto.randomUUID()}`;
    const id = await s3.create(key, {
        type: "application/octet-stream",
        contentDisposition: "attachment; filename*=UTF-8''big.bin",
    });
    const first = new Uint8Array(5 * MiB).fill(1);
    const last = new Uint8Array(1000).fill(2);

    const url1 = await s3.presignPart(key, id, 1, first.byteLength, 60);
    const url2 = await s3.presignPart(key, id, 2, last.byteLength, 60);
    const res1 = await put(url1, first);
    expect(res1.status).toBe(200);
    expect(res1.headers.get("etag")).toBeTruthy();
    expect((await put(url2, last)).status).toBe(200);

    const parts = await s3.listParts(key, id);
    expect(parts?.map((p) => [p.partNumber, p.size])).toEqual([
        [1, first.byteLength],
        [2, last.byteLength],
    ]);
    await s3.complete(key, id, parts ?? []);
    expect(await s3.size(key)).toBe(first.byteLength + last.byteLength);
    // S3 no longer knows a completed upload.
    expect(await s3.listParts(key, id)).toBeNull();

    await s3.remove(key);
    expect(await s3.size(key)).toBeNull();
});

s3Test("aborting frees the upload, and aborting twice is fine", async () => {
    const s3 = store();
    const key = `files/test/${crypto.randomUUID()}`;
    const id = await s3.create(key, {
        type: "text/plain",
        contentDisposition: "attachment",
    });
    await s3.abort(key, id);
    await s3.abort(key, id);
    expect(await s3.listParts(key, id)).toBeNull();
});

// Signing is local, so this runs everywhere.
test("part URLs sign Content-Length, so S3 refuses any other size", async () => {
    const s3 = createS3Multipart({
        client: new S3Client({
            region: "us-east-1",
            endpoint: "http://s3.test",
            forcePathStyle: true,
            credentials: { accessKeyId: "a", secretAccessKey: "b" },
        }),
        bucket: "blobs",
    });
    const url = new URL(await s3.presignPart("files/u/f", "up", 3, 1234, 60));
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toContain(
        "content-length",
    );
    expect(url.searchParams.get("partNumber")).toBe("3");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("60");
});
