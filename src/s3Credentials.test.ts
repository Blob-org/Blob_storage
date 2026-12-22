import { afterEach, expect, test } from "bun:test";
import type { Logger } from "./log";
import {
    type AwsCredentials,
    type CredentialProvider,
    hasStaticKeys,
    refreshingS3Clients,
} from "./s3Credentials";
import { createS3Store } from "./storage";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The access key and session token a client signs with, read from a
// presigned URL (signing is local, so nothing is sent).
function signer(url: string) {
    const params = new URL(url).searchParams;
    return {
        accessKeyId: params.get("X-Amz-Credential")?.split("/")[0],
        sessionToken: params.get("X-Amz-Security-Token"),
    };
}

const presignedBy = (clients: () => { presignClient: Bun.S3Client }) =>
    signer(
        clients().presignClient.presign("files/u/f", {
            bucket: "test-bucket",
            region: "eu-central-1",
            expiresIn: 60,
        }),
    );

const creds = (id: string, expiresInMs?: number): AwsCredentials => ({
    accessKeyId: id,
    secretAccessKey: `secret-${id}`,
    sessionToken: `token-${id}`,
    expiration:
        expiresInMs === undefined
            ? undefined
            : new Date(Date.now() + expiresInMs),
});

// Returns the queued answers in order; an Error is thrown instead.
function fakeProvider(answers: (AwsCredentials | Error)[]) {
    const calls: { forceRefresh?: boolean }[] = [];
    const provider: CredentialProvider = async (options = {}) => {
        calls.push(options);
        const next = answers[Math.min(calls.length - 1, answers.length - 1)];
        if (next instanceof Error) throw next;
        return next as AwsCredentials;
    };
    return { provider, calls };
}

const logged: { level: string; message: string }[] = [];
const log: Logger = {
    debug: (message) => logged.push({ level: "debug", message }),
    info: (message) => logged.push({ level: "info", message }),
    warn: (message) => logged.push({ level: "warn", message }),
    error: (message) => logged.push({ level: "error", message }),
};

const stops: (() => void)[] = [];
afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    logged.length = 0;
});

test("signs with the provider's credentials, session token included", async () => {
    const { provider } = fakeProvider([creds("ASIAFIRST")]);
    const { clients, stop } = await refreshingS3Clients({ provider });
    stops.push(stop);

    expect(presignedBy(clients)).toEqual({
        accessKeyId: "ASIAFIRST",
        sessionToken: "token-ASIAFIRST",
    });
});

test("refreshes before the credentials expire, forcing the SDK past its cache", async () => {
    const { provider, calls } = fakeProvider([
        creds("ASIAFIRST", 1050),
        creds("ASIASECOND", 60 * 60 * 1000),
    ]);
    const { clients, stop } = await refreshingS3Clients({
        provider,
        log,
        refreshMarginMs: 1000,
        retryMs: 10,
    });
    stops.push(stop);
    expect(presignedBy(clients).accessKeyId).toBe("ASIAFIRST");

    await sleep(200);

    expect(calls).toEqual([{}, { forceRefresh: true }]);
    expect(presignedBy(clients).accessKeyId).toBe("ASIASECOND");
    expect(logged).toContainEqual({
        level: "info",
        message: "s3 credentials refreshed",
    });
});

test("keeps the current credentials and retries when a refresh fails", async () => {
    const { provider, calls } = fakeProvider([
        creds("ASIAFIRST", 1300),
        new Error("agent unreachable"),
        creds("ASIATHIRD", 60 * 60 * 1000),
    ]);
    const { clients, stop } = await refreshingS3Clients({
        provider,
        log,
        refreshMarginMs: 1000,
        retryMs: 200,
    });
    stops.push(stop);

    await sleep(400);
    expect(calls.length).toBe(2);
    expect(presignedBy(clients).accessKeyId).toBe("ASIAFIRST");
    expect(logged).toContainEqual({
        level: "warn",
        message: "s3 credentials refresh failed",
    });

    await sleep(250);
    expect(calls.length).toBe(3);
    expect(presignedBy(clients).accessKeyId).toBe("ASIATHIRD");
});

test("waits at least the retry delay when credentials are already inside the margin", async () => {
    const { provider, calls } = fakeProvider([creds("ASIASHORT", 100)]);
    const { stop } = await refreshingS3Clients({
        provider,
        refreshMarginMs: 1000,
        retryMs: 150,
    });
    stops.push(stop);

    await sleep(60);
    expect(calls.length).toBe(1);
});

test("never refreshes credentials that don't expire", async () => {
    const { provider, calls } = fakeProvider([creds("AKIASTATIC")]);
    const { stop } = await refreshingS3Clients({
        provider,
        refreshMarginMs: 0,
        retryMs: 1,
    });
    stops.push(stop);

    await sleep(30);
    expect(calls.length).toBe(1);
});

test("stop cancels the pending refresh", async () => {
    const { provider, calls } = fakeProvider([creds("ASIAFIRST", 1030)]);
    const { stop } = await refreshingS3Clients({
        provider,
        refreshMarginMs: 1000,
        retryMs: 10,
    });
    stop();

    await sleep(80);
    expect(calls.length).toBe(1);
});

test("a store built on rotating clients signs with the current ones", async () => {
    // Bun's S3Client takes the bucket and region from the environment.
    const saved = {
        bucket: process.env.S3_BUCKET,
        region: process.env.S3_REGION,
    };
    process.env.S3_BUCKET = "test-bucket";
    process.env.S3_REGION = "eu-central-1";
    stops.push(() => {
        process.env.S3_BUCKET = saved.bucket;
        process.env.S3_REGION = saved.region;
        if (saved.bucket === undefined) delete process.env.S3_BUCKET;
        if (saved.region === undefined) delete process.env.S3_REGION;
    });
    const { provider } = fakeProvider([
        creds("ASIAFIRST", 1030),
        creds("ASIASECOND", 60 * 60 * 1000),
    ]);
    const { clients, stop } = await refreshingS3Clients({
        provider,
        publicEndpoint: "http://localhost:9090",
        refreshMarginMs: 1000,
        retryMs: 10,
    });
    stops.push(stop);
    const store = createS3Store(clients);

    const before = new URL(store.signedUrl("files/u/f", 60));
    expect(before.host).toBe("localhost:9090");
    expect(signer(before.href).accessKeyId).toBe("ASIAFIRST");

    await sleep(150);
    expect(signer(store.signedUrl("files/u/f", 60)).accessKeyId).toBe(
        "ASIASECOND",
    );
});

test("static keys in either naming skip the credential chain", () => {
    expect(hasStaticKeys({ S3_ACCESS_KEY_ID: "AKIA1" })).toBe(true);
    expect(hasStaticKeys({ AWS_ACCESS_KEY_ID: "AKIA1" })).toBe(true);
    expect(hasStaticKeys({})).toBe(false);
    expect(hasStaticKeys({ S3_ACCESS_KEY_ID: "" })).toBe(false);
});
