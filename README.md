# js_practice

A personal sandbox for practicing JavaScript/TypeScript with [Bun](https://bun.com). It holds a few small, independent experiments rather than one finished app.

## Requirements

- Bun v1.3 or newer

## Getting started

```bash
bun install   # install dependencies
bun run dev   # start the dev server with --watch (runs src/app.ts)
```

Then open http://localhost:3000.

The file API needs a token from the `auth_service` repo, which should run on port 4000 (see its README). Files are stored in AWS S3, so the server won't start until the S3 variables below are set (see [S3 setup](#s3-setup)).

### Environment

Bun loads `.env` automatically, and `.env` is ignored by git.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | **required** | Postgres that holds file records and the event outbox, e.g. `postgres://blob:blob@localhost:5432/blob`. Tables are created at startup. |
| `KAFKA_BROKERS` | **required** for the relay | Comma-separated Kafka bootstrap servers for `src/relay.ts`, e.g. `localhost:9094`. The API server doesn't use it. |
| `S3_BUCKET` | **required** | Bucket that holds the files. |
| `S3_REGION` | — | Bucket region, e.g. `eu-central-1`. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | AWS credential chain | Access key of the IAM user below. The `AWS_*` names work too. Leave both unset on EKS: credentials then come from Pod Identity (see [Running on EKS](#running-on-eks)). |
| `S3_ENDPOINT` | AWS | Set only for a local S3-compatible server such as S3Mock. |
| `S3_PUBLIC_ENDPOINT` | `S3_ENDPOINT` | Address that clients use to reach S3, if it differs from the server's (Docker). Download links are signed for it. |
| `MAX_UPLOAD_BYTES` | `26214400` (25 MB) | Larger uploads get `413`. |
| `DOWNLOAD_URL_TTL` | `300` | Seconds a download link stays valid. |
| `MAX_MULTIPART_BYTES` | `5368709120` (5 GiB) | Largest file for a direct-to-S3 multipart upload; larger gets `413`. |
| `MAX_OPEN_UPLOADS` | `5` | Multipart uploads one user may have open at once; more gets `429`. |
| `MAX_USER_BYTES` | `10737418240` (10 GiB) | Total bytes one user may store: every file record plus open multipart uploads at their declared size. An upload that would pass it gets `413` with code `quota_exceeded`, `usedBytes` and `maxUserBytes`. Checked atomically for multipart uploads; parallel small form uploads can overshoot by at most one file each. |
| `PART_URL_TTL` | `900` | Seconds a presigned part URL stays valid. |
| `UPLOAD_TTL` | `86400` | Seconds a multipart upload may stay open before it expires (`410`). |
| `UPLOAD_SWEEP_INTERVAL` | `600` | Seconds between sweeps that abort expired multipart uploads and free their parts. |
| `AUTH_ISSUER` | `http://localhost:4000` | Expected `iss` of access tokens. |
| `AUTH_JWKS_URL` | `$AUTH_ISSUER/.well-known/jwks.json` | Where the public keys are fetched from (cached). |
| `AUTH_AUDIENCE` | `blob_storage` | Expected `aud` of access tokens. |
| `CORS_ORIGIN` | `http://localhost:5173` | Browser frontend allowed to call the API. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. Lower levels are dropped (see [Logging](#logging)). |

## Project layout

| Path | What it is |
| --- | --- |
| `src/app.ts` | `Bun.serve()` server exported as `startServer({ port, store, verify, log, corsOrigin, maxUploadBytes, downloadUrlTtl })`. Any unmatched path serves `index.html`. |
| `src/routes.ts` | Route table for the server: `/styles.css` and the file upload/download API (see below). |
| `src/log.ts`, `src/requestLog.ts` | JSON line logger (`createLogger`), and the wrapper that gives each request an id and writes its access line (see [Logging](#logging)). |
| `src/metadata.ts` | File records and the event outbox in Postgres (`createPostgresMetadata`, via `Bun.sql`), the schema (`migrate`), and an in-memory version for tests. |
| `src/relay.ts`, `src/broker.ts` | The outbox relay (its own process) and the Kafka producer it publishes with (see [Upload events](#upload-events)). |
| `scripts/backfill-records.ts` | One-off copy of pre-Postgres `<key>.json` records from S3 into the `files` table. |
| `src/storage.ts` | `FileStore` interface with an S3 implementation (`createS3Store`, using Bun's built-in `S3Client`) and an in-memory one for tests. `fileKey(owner, id)` builds `files/<owner>/<id>`. |
| `src/s3Credentials.ts` | Without an access key in the environment, loads AWS credentials through the SDK's default chain (EKS Pod Identity) for Bun's `S3Client` and refreshes them before they expire. |
| `Dockerfile`, `compose.yaml` | Container image and the local Docker stack (see [Run with Docker](#run-with-docker)). |
| `openapi.yaml`, `src/docs.ts` | OpenAPI spec and the `/docs` + `/openapi.json` routes. `src/openapi.test.ts` fails if a route is added or removed without updating the spec. |
| `src/auth.ts` | `createVerifier(...)`: checks the `Authorization: Bearer` JWT against auth_service's public keys. |
| `index.html`, `styles.css` | Static "Six things in a row" demo page (a row of six items plus a stack of avatars). |
| `src/consumer/` | Checksum consumer for `file.uploaded` events (see [Checksum consumer](#checksum-consumer)). |
| `src/app.test.ts` | End-to-end tests for upload, download links, size limit, storage errors, token checks, file ownership, CORS and the log lines (captured through the injected logger). Uses the in-memory store and signs its own tokens, so neither S3 nor auth_service needs to run. |
| `context/summarize.md` | Notes summarizing the work done in this repo so far. |
| `.husky/`, `.github/workflows/ci.yml` | Git hooks and CI (see [Checks](#checks)). |

## File API

Full reference with request/response schemas: **http://localhost:3000/docs** (Swagger UI). Click **Authorize**, paste an access token from auth_service, and use **Try it out**. The raw spec is `openapi.yaml`, also served at `/openapi.json`.

| Method & path | Description |
| --- | --- |
| `POST /upload` | Multipart form with a `file` field. Stores the file in S3 as owned by the token's user. Returns `{ id, ownerId, name, size, type, sha256, createdAt }`. `413` if the file is over `MAX_UPLOAD_BYTES`. |
| `POST /uploads` | Starts a direct-to-S3 multipart upload for a file over `MAX_UPLOAD_BYTES`: JSON `{ name, size, type, sha256 }`. Returns `{ id, fileId, partSize, partCount, expiresAt, ... }`. `400` with `maxUploadBytes` for smaller files. |
| `POST /uploads/:id/parts` | JSON `{ partNumbers }` (up to 100). Returns a presigned S3 `PUT` URL per part, signed for that part's exact size. |
| `GET /uploads` | The caller's open uploads, so any device can resume one. |
| `GET /uploads/:id/parts` | The parts S3 already holds, for resuming. |
| `POST /uploads/:id/complete` | Joins the parts S3 holds, checks the size, and writes the record and its `file.uploaded` event like `POST /upload`. Safe to retry. |
| `DELETE /uploads/:id` | Aborts the upload and frees its parts. |
| `GET /files` | Returns `{ files: [...] }`: every file the caller uploaded (same fields as the upload response), newest first. |
| `GET /download/:id` | Returns `{ url, expiresAt, name, size, type, sha256 }`, where `url` is a presigned S3 link that downloads the file and expires after `DOWNLOAD_URL_TTL` seconds. `404` if the id is unknown or the file belongs to another user. |
| `DELETE /files/:id` | Permanently removes the file and its record (`204`). Earlier download links stop working. `404` if the id is unknown or the file belongs to another user. |
| `DELETE /files` | Erases every file the caller owns, for GDPR's right to erasure, and returns `{ deleted }`. auth_service calls it with the user's token when an account is deleted. Safe to retry. |

All these routes need `Authorization: Bearer <access token>` and return `401` without a valid one. If S3 can't be reached they return `502`.

Each upload's bytes are stored in S3 as `files/<user>/<id>`, and its record (the fields above) in the Postgres `files` table. Records written before Postgres were `files/<user>/<id>.json` objects; copy them over once with `bun scripts/backfill-records.ts`. The `sha256` is computed when the file is uploaded; for a multipart upload the browser sends it and the checksum consumer verifies it. Downloads go straight from S3 to the client, so the server doesn't re-check it; a client can compare it with the downloaded bytes.

### Multipart uploads (ADR 0012)

Files over `MAX_UPLOAD_BYTES` skip this server: the browser asks `POST /uploads` to start one, gets presigned part URLs, `PUT`s each part straight to S3 and keeps the `ETag` S3 answers with, then calls complete. Upload rows live in the Postgres `uploads` table. Multipart calls use the AWS SDK (Bun's `S3Client` can't do multipart), configured from the same `S3_*` variables; part URLs are signed for `S3_PUBLIC_ENDPOINT` like download links. A sweeper in the server aborts uploads left open past `UPLOAD_TTL`.

The bucket needs a CORS rule that allows `PUT` from the app's origins and exposes `ETag`, and a lifecycle rule that aborts incomplete multipart uploads after 2 days as a backstop for the sweeper. Apply both once per bucket:

```bash
BUCKET_CORS_ORIGINS=https://files.example.com bun scripts/configure-bucket.ts
```

Local S3Mock already allows every origin and exposes all headers, so Compose needs neither.

```bash
TOKEN=$(curl -s -X POST localhost:4000/login -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"password123"}' | jq -r .accessToken)
curl -H "Authorization: Bearer $TOKEN" -F file=@some.pdf http://localhost:3000/upload
URL=$(curl -s -H "Authorization: Bearer $TOKEN" http://localhost:3000/download/<id> | jq -r .url)
curl -OJ "$URL"
```

## Upload events

Every upload publishes a `file.uploaded` event to Kafka, so post-upload work runs in other services without slowing the upload down ([ADR 0010](https://github.com/Blob-org/Blob_docs/tree/main/docs/decisions)).

- **Outbox.** `POST /upload` writes the bytes to S3, then the record and the event in **one Postgres transaction** (`files` and `outbox` tables). A record never exists without its event, or the event without its record.
- **Relay.** `bun src/relay.ts` (the `relay` service in Docker) polls the outbox every 500 ms, sends each event to Kafka with an idempotent producer and `acks=all`, and deletes it once Kafka has it. If Kafka refuses, the event stays and is retried after 1 s, 2 s, 4 s … up to 5 min. Several relays can run at once: `FOR UPDATE SKIP LOCKED` gives each event to one of them. It creates the `file.uploaded` topic at startup if it's missing.
- **At-least-once.** A relay that crashes after Kafka accepted an event but before deleting it sends it again. Consumers must dedupe on `eventId`.

The message is on topic `file.uploaded`, keyed by file id (so all events for one file are in order on one partition), with headers `event-id`, `event-type` and `request-id`. The value is JSON:

```json
{"eventId":"…","fileId":"…","ownerId":"42","name":"report.pdf","size":1024,"type":"application/pdf","sha256":"…","createdAt":"2026-12-08T12:00:00.000Z","requestId":"6f1c…"}
```

`type` is the file's MIME type. `name` is user input: treat it as untrusted. `requestId` is the upload's `X-Request-Id`, so an upload can be followed through every consumer's logs.

### Run with Docker

Each repo has its own `compose.yaml`. auth_service's stack creates a shared Docker network called `blob-storage`, and this stack joins it, so start auth first:

```bash
cd ../Blob_auth && docker compose up -d --build   # http://localhost:4000
cd ../blob_service && docker compose up -d --build   # http://localhost:3000, S3Mock :9090, Postgres :5432, Kafka :9094
```

auth_service needs `AUTH_PRIVATE_KEY` in its `.env` (see its README). This stack needs no `.env`: the S3, Postgres and Kafka settings are in `compose.yaml`. To watch events arrive: `docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9092 --topic file.uploaded --from-beginning --property print.headers=true`.

For the web app, also start [Blob_api_gateway](https://github.com/Blob-org/Blob_api_gateway) and [Blob_frontend](https://github.com/Blob-org/Blob_frontend), then open http://localhost:5173:

```bash
cd ../Blob_api_gateway && docker compose up -d --build   # :8080, routes /api/auth/* and /api/blob/*
cd ../Blob_frontend && docker compose up -d --build   # :5173
```

The frontend only talks to the gateway, which forwards `/api/blob/<path>` here as `/<path>` (for example `/api/blob/files` → `GET /files`).

Then use the curl commands from [File API](#file-api). Register first with `curl -X POST localhost:4000/register -H 'content-type: application/json' -d '{"email":"me@example.com","password":"password123"}'`.

| To | Run |
| --- | --- |
| Follow the logs | `docker compose logs -f` (in either repo) |
| Rebuild after a code change | `docker compose up -d --build` |
| Stop | `docker compose down` (add `-v` in auth_service to also delete its users) |

Inside Docker, the server reaches S3 at `http://s3:9090`, but your machine reaches it at `localhost:9090`. `S3_PUBLIC_ENDPOINT` makes download links use the second address. The server also fetches auth's public keys from `http://auth:4000`, while tokens still name `http://localhost:4000` as their issuer.

### S3 setup

One-time setup in the AWS console:

1. **S3 → Create bucket.** Pick a name such as `blob-storage-<you>` and a region. Leave **Block all public access** on: files are only reachable through presigned links.
2. **IAM → Users → Create user** (no console access). Attach an inline policy that allows only what the service does:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": [
           "s3:PutObject",
           "s3:GetObject",
           "s3:DeleteObject",
           "s3:AbortMultipartUpload",
           "s3:ListMultipartUploadParts"
         ],
         "Resource": "arn:aws:s3:::<bucket>/files/*"
       },
       {
         "Effect": "Allow",
         "Action": "s3:ListBucket",
         "Resource": "arn:aws:s3:::<bucket>",
         "Condition": { "StringLike": { "s3:prefix": "files/*" } }
       },
       {
         "Effect": "Allow",
         "Action": "s3:ListBucketMultipartUploads",
         "Resource": "arn:aws:s3:::<bucket>"
       }
     ]
   }
   ```
   | Permission | Used by |
   | --- | --- |
   | `s3:PutObject` | `POST /upload`, and starting, uploading parts of and completing a multipart upload (the presigned part URLs only work if the signer may `PutObject`). |
   | `s3:GetObject` | Download links, the checksum consumer, and checking an object's size or existence. |
   | `s3:DeleteObject` | `DELETE /files/:id`, `DELETE /files` (account erasure), and removing a multipart object whose size doesn't match. |
   | `s3:AbortMultipartUpload` | `DELETE /uploads/:id`, the expiry sweeper and erasure. |
   | `s3:ListMultipartUploadParts` | Completing and resuming an upload (`GET /uploads/:id/parts`): the part list comes from S3, not the client. |
   | `s3:ListBucket` on `files/*` | `GET /files` and erasure list the caller's prefix. |
   | `s3:ListBucketMultipartUploads` | Erasure aborts every open upload under the user's prefix, including ones no row knows about. |

   No bucket settings and nothing outside `files/`. `scripts/configure-bucket.ts` needs `s3:PutBucketCORS` and `s3:PutLifecycleConfiguration`; run it once as an admin, never with the service's key.
3. On that user, **Security credentials → Create access key**, then put the values in `.env`:
   ```bash
   S3_BUCKET=blob-storage-you
   S3_REGION=eu-central-1
   S3_ACCESS_KEY_ID=AKIA...
   S3_SECRET_ACCESS_KEY=...
   ```

#### Running on EKS

In production the server and the checksum consumer run on EKS with no access key. [Blob_infra](https://github.com/Blob-org/Blob_infra#cloud-resources-terraform) creates an IAM role for each (`storage` with the policy above, `checksum` with `s3:GetObject` only) and binds it to the pod's service account with EKS Pod Identity. Leave `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` unset there and set `S3_BUCKET` and `S3_REGION` only.

Bun's `S3Client` can't fetch those credentials itself, so `src/s3Credentials.ts` loads them through the AWS SDK's default chain (Pod Identity, IRSA, SSO or a profile) and passes them, with their session token, to Bun's client. It fetches new ones 20 minutes before they expire, so a presigned part URL (15 minutes) or download link always outlives the credentials that signed it; keep `PART_URL_TTL` and `DOWNLOAD_URL_TTL` under 20 minutes. If a refresh fails, the current credentials stay in use and it retries every 30 s, logging `s3 credentials refresh failed`. The multipart calls use the AWS SDK, which finds the same credentials on its own.

To develop without AWS, run a local S3-compatible server. [Adobe S3Mock](https://github.com/adobe/S3Mock) works and accepts any credentials:

```bash
docker run --rm -p 9090:9090 -e COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=blobs adobe/s3mock
```

```bash
# .env
S3_ENDPOINT=http://localhost:9090
S3_BUCKET=blobs
S3_REGION=us-east-1
S3_ACCESS_KEY_ID=test
S3_SECRET_ACCESS_KEY=test
```

Remove `S3_ENDPOINT` and use the real values when switching to AWS. S3Mock keeps files only while the container runs, and doesn't check signatures. (MinIO's Docker images are no longer publicly available.)

### End-to-end check

`bun run e2e` runs `scripts/e2e.ts` against real running services instead of the in-memory store. It registers two users in auth_service, then checks token rejection (none, garbage, forged key), the size limit, a 1 MB upload and its presigned download (same SHA-256), the file list, ownership, unknown ids and CORS. It prints `PASS`/`FAIL` per check and exits non-zero if any fail.

Start three things first:

```bash
# 1. S3Mock (see above), bucket "blobs"
# 2. auth_service on :4000, in its own checkout
bun run gen-key >> .env   # once, if .env has no AUTH_PRIVATE_KEY yet
COOKIE_SECURE=false bun src/app.ts
# 3. this server on :3000, pointed at S3Mock
S3_ENDPOINT=http://localhost:9090 S3_BUCKET=blobs S3_REGION=us-east-1 \
  S3_ACCESS_KEY_ID=test S3_SECRET_ACCESS_KEY=test MAX_UPLOAD_BYTES=2000000 bun src/app.ts
```

Then run it with the same `MAX_UPLOAD_BYTES`. Setting `E2E_S3_URL` also checks that both objects landed under `files/<user>/` in the bucket:

```bash
MAX_UPLOAD_BYTES=2000000 E2E_S3_URL=http://localhost:9090 bun run e2e
```

`E2E_AUTH_URL` and `E2E_BLOB_URL` override the default ports. S3Mock doesn't check signatures, so this doesn't prove that download links expire.

## Logging

The server writes one JSON object per line to stdout, in the same format as auth_service and the API gateway:

```json
{"time":"2026-10-30T12:00:00.000Z","level":"info","service":"blob","message":"request","requestId":"6f1c…","method":"GET","route":"/download/:id","status":200,"ms":4,"userId":"42"}
```

Every line has `time` (ISO 8601), `level`, `service` (`"blob"`) and `message`. Lines written while serving a request also have `requestId`.

**Request ids.** The server reads `X-Request-Id` (the API gateway sends one). If it's missing or doesn't match `^[A-Za-z0-9._-]{1,128}$`, it generates a UUID. The id goes on every log line for that request and back in the `X-Request-Id` response header, including on errors and `OPTIONS`, so a client can quote it when reporting a problem.

**`LOG_LEVEL`** is `debug`, `info` (default), `warn` or `error`. Lines below it are dropped.

| Level | Message | Fields |
| --- | --- | --- |
| info | `listening` | `port` (at startup) |
| info | `request` | `method`, `route` (the pattern such as `/download/:id`, never the URL or query string), `status`, `ms`, plus `userId` when authenticated. One per request. |
| info | `file uploaded` | `fileId`, `size`, `type`, `userId` |
| warn | `upload rejected` | `reason` (`too large`, `missing file` or `bad form`), `userId`, and `size` when too large |
| debug | `files listed` | `count`, `userId` |
| info | `download link issued` | `fileId`, `userId`, `expiresAt` |
| info | `s3 credentials refreshed` | `expiresAt` (EKS only: credentials from the AWS chain) |
| warn | `s3 credentials refresh failed` | `error`, `expiresAt` of the credentials still in use; retried every 30 s |
| info | `file not found` | `fileId`, `userId` |
| info | `file deleted` | `fileId`, `size`, `userId` |
| info | `all files deleted` | `count`, `userId` (`DELETE /files`) |
| error | `erasure incomplete` | `deleted` (records removed before the failure), `userId`. Retry `DELETE /files` to finish. |
| warn | `auth failed` | `reason`: `missing`, `malformed`, `expired`, `invalid signature`, `wrong audience`, `invalid claims` or `key fetch failed` |
| error | `public key fetch failed` | `error` (auth_service's JWKS couldn't be loaded) |
| error | `storage request failed` | `operation` (`put`, `insert`, `get`, `list` or `delete`), `error` |
| error | `unhandled error` | `error` |

The relay logs with `service` `"blob-relay"`:

| Level | Message | Fields |
| --- | --- | --- |
| info | `relay started` | `brokers` |
| info | `event published` | `eventId`, `eventType`, `requestId` |
| warn | `event publish failed` | `eventId`, `eventType`, `requestId`, `attempts`, `error` (retried later) |
| error | `outbox drain failed` | `error` (Postgres unreachable; retried) |

Never logged: the `Authorization` header, cookies, tokens, download URLs (their signature is a credential), S3 keys and query strings.

In Docker, `compose.yaml` sets `LOG_LEVEL: info` and rotates the container's logs (`json-file`, 3 × 10 MB). Read them with `docker compose logs -f blob`, or filter with `jq`, e.g. `docker compose logs --no-log-prefix blob | jq 'select(.requestId == "…")'`.

## Checksum consumer

`src/consumer/main.ts` runs as its own process (`bun src/consumer/main.ts`, compose service `checksum`). It reads `file.uploaded` events from Kafka as consumer group `blob-checksum`, re-reads each file's bytes from S3, and compares them with the event's `size` and `sha256`. A match sets the file's `status` (a column on the `files` table) to `ready`, a mismatch to `rejected` with `status_reason`. Uploads start as `processing`; files from before this existed count as `ready`. A status only ever moves out of `processing`, so repeats and late events can't undo it. `GET /files` and `POST /upload` return `status` (and `statusReason` when rejected), and `GET /download/:id` answers 409 for a rejected file.

| Piece | Where | How it works |
| --- | --- | --- |
| Idempotency | `processed_events` table, PK `(consumer, event_id)` | Checked before handling, written after success and before the offset commit. A redelivered event is committed and skipped. |
| Retries | topic `file.uploaded.blob-checksum.retry`, group `blob-checksum-retry` | A failed event is copied there with `attempt` and `retry-at` headers (1s, 2s, 4s… up to 60s), then committed. A separate group waits for `retry-at`, so retries never hold up new events. |
| Dead letters | topic `file.uploaded.blob-checksum.dlq` | After `CHECKSUM_MAX_ATTEMPTS` (default 5) tries, or at once for a malformed event, the message goes here with `dead-letter-reason` and `source-topic/partition/offset` headers. Its file stays `processing`. |
| Crashes | | If Kafka or Postgres fails mid-message, nothing is committed and the process exits non-zero. After a restart the message is handled again; the steps above make that safe. |

Environment: `KAFKA_BROKERS` (comma-separated), `DATABASE_URL`, the `S3_*` variables, and optionally `CHECKSUM_MAX_ATTEMPTS`. Every log line carries `consumer`, `eventId` and the upload's `requestId`, so one upload can be followed from the request through the consumer.

| Level | Message | Extra fields |
| --- | --- | --- |
| info | `event processed`, `file verified`, `duplicate event skipped`, `file gone before checksum` | `attempt`, `fileId`, `userId` |
| warn | `file rejected` | `reason`, `size` |
| warn | `event failed, will retry` | `attempt`, `error` |
| error | `event dead-lettered` | `attempt`, `reason` |
| error | `consumer crashed` | `error` |

## Checks

| Command | What it does |
| --- | --- |
| `bun test` | Runs the tests. The Postgres and Kafka integration tests (`*.pg.test.ts`, `*.kafka.test.ts`) run only when `TEST_DATABASE_URL` / `TEST_KAFKA_BROKERS` are set, as in CI. `TEST_DATABASE_URL`'s tables are wiped. |
| `bun run typecheck` | Type-checks with `tsc --noEmit`. |
| `bun run lint` | Lint and format check with Biome. |
| `bun run lint:fix` | Same, applying fixes. |

These run automatically as well:

- **pre-commit** (Husky): `lint-staged` runs Biome on staged files.
- **pre-push** (Husky): typecheck and tests.
- **CI** (GitHub Actions, on pushes to `main` and on pull requests): Biome, typecheck and tests, with Postgres and Kafka service containers for the integration tests.

**Security** (`.github/workflows/security.yml`, on every PR, on push to `main` and weekly):

| Job | What it checks |
| --- | --- |
| `secrets (gitleaks)` | No secrets anywhere in the git history. |
| `dependencies (bun audit)` | No known vulnerabilities of moderate severity or above in the dependencies. One dev-only advisory is ignored; the reason is in Blob_infra's `reusable-security.yml`. |
| `codeql (…)` | Static analysis of the TypeScript and of the workflow files. Findings appear under the repo's **Security → Code scanning**. Skipped (not failed) where code scanning isn't available. |
| `image (trivy)` | Builds the Docker image and fails on HIGH or CRITICAL vulnerabilities that have a fix, or on secrets baked into the image. |

Dependabot (`.github/dependabot.yml`) opens weekly update PRs for dependencies, the base image and the GitHub Actions. It skips releases younger than 14 days. Each release gets an SBOM (`sbom.cdx.json`, CycloneDX) listing everything in the image.

**Static analysis** (`.github/workflows/static-analysis.yml`, on every PR and on push to `main`): Semgrep's security rules, plus actionlint, shellcheck, hadolint and Trivy misconfiguration checks for whichever workflows, scripts and Dockerfiles the repo has. What each covers and how to accept a finding: [Blob_infra](https://github.com/Blob-org/Blob_infra#what-static-analysis-runs-where).

## PR rules

The PR, security and static-analysis checks are shared: each workflow here calls its version in [Blob_infra](https://github.com/Blob-org/Blob_infra#shared-workflows) pinned by commit SHA (Dependabot proposes a new release on its weekly run once it is 14 days old), so a check is changed there, not here. In branch protection the PR checks are named `pr-checks / labels` and `pr-checks / issue`.

Every pull request runs `.github/workflows/pr-checks.yml`, which has two checks:

- **labels**: the PR needs at least one of `feature`, `enhancement`, `bug` or `documentation`. A PR labelled `wontfix`, `invalid` or `duplicate` fails.
- **issue**: the PR must reference an open GitHub issue in one of these ways:
  - `Closes #123` in the description (this also closes the issue when the PR merges)
  - `#123` in the title
  - a branch named like `feat/123-short-desc`

To make the checks block merging, add `pr-checks / labels` and `pr-checks / issue` as required status checks in the branch protection rule for `main`.

The issue check is a step in Blob_infra's `reusable-pr-checks.yml`; its tests are in Blob_infra's `tests/`.

## Releases

Pushing a version tag runs `.github/workflows/release.yml`. It re-runs the CI checks (lint, typecheck, test) on the tagged commit and, only if they pass, publishes a GitHub release:

```bash
git switch main && git pull
git tag v1.1.0
git push origin v1.1.0
```

- Use semver: bump PATCH for fixes, MINOR for features, MAJOR for breaking changes.
- A tag with a suffix, such as `v1.2.0-beta.1`, is published as a pre-release.
- Release notes are generated from merged PRs and grouped by label (see `.github/release.yml`).
- If CI fails, no release is created. Fix the problem, delete the tag (`git push --delete origin v1.1.0 && git tag -d v1.1.0`) and tag again.

## Known issues

- Uploads are read fully into memory before being written to disk, so very large files use a lot of RAM.
- Files in a local `uploads/` folder from before the switch to S3 aren't migrated and are no longer served. The folder can be deleted.
- `.claude/skills/authentication/SKILL.md` is still the empty template; its instructions haven't been written.
