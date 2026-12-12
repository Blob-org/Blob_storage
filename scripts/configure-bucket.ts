// Applies the bucket settings that direct-to-S3 multipart uploads need
// (ADR 0012). Run once per bucket, and again when the app's origins change:
//
//   BUCKET_CORS_ORIGINS=https://files.example.com bun scripts/configure-bucket.ts
//
// - CORS: browsers PUT parts straight to the bucket from the app's origins
//   and must read the ETag header S3 answers with.
// - Lifecycle: aborts incomplete multipart uploads after 2 days, a backstop
//   for the server's own sweeper.
//
// Uses the same S3_* variables as the server. S3Mock (local Compose) allows
// every origin already and has no lifecycle rules, so this is for real S3.
import {
    PutBucketCorsCommand,
    PutBucketLifecycleConfigurationCommand,
    S3Client,
} from "@aws-sdk/client-s3";

const env = process.env;
const bucket = env.S3_BUCKET ?? env.AWS_BUCKET;
const origins = (env.BUCKET_CORS_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

if (!bucket) throw new Error("S3_BUCKET is not set.");
if (origins.length === 0 || origins.includes("*")) {
    throw new Error(
        "Set BUCKET_CORS_ORIGINS to the app's origins, comma-separated (never *).",
    );
}

const accessKeyId = env.S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID;
const secretAccessKey = env.S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY;
const endpoint = env.S3_ENDPOINT ?? env.AWS_ENDPOINT;
const client = new S3Client({
    region: env.S3_REGION ?? env.AWS_REGION ?? "us-east-1",
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(accessKeyId && secretAccessKey
        ? { credentials: { accessKeyId, secretAccessKey } }
        : {}),
});

await client.send(
    new PutBucketCorsCommand({
        Bucket: bucket,
        CORSConfiguration: {
            CORSRules: [
                {
                    AllowedOrigins: origins,
                    AllowedMethods: ["PUT"],
                    AllowedHeaders: ["content-type", "content-length"],
                    ExposeHeaders: ["ETag"],
                    MaxAgeSeconds: 3600,
                },
            ],
        },
    }),
);

await client.send(
    new PutBucketLifecycleConfigurationCommand({
        Bucket: bucket,
        LifecycleConfiguration: {
            Rules: [
                {
                    ID: "abort-incomplete-multipart-uploads",
                    Status: "Enabled",
                    Filter: { Prefix: "files/" },
                    AbortIncompleteMultipartUpload: { DaysAfterInitiation: 2 },
                },
            ],
        },
    }),
);

console.log(
    `Configured ${bucket}: PUT from ${origins.join(", ")}, incomplete uploads aborted after 2 days.`,
);
