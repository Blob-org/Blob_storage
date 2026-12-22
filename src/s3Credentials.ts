import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { S3Client } from "bun";
import type { Logger } from "./log";

// Bun's S3Client reads credentials only from S3_*/AWS_* environment
// variables. On EKS there are none: the Pod Identity agent hands out
// short-lived credentials instead. So when no access key is set, credentials
// come from the AWS SDK's default chain (Pod Identity, IRSA, SSO, profiles…)
// and are passed to Bun's S3Client, which is rebuilt before they expire.

export type AwsCredentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    expiration?: Date;
};

export type CredentialProvider = (options?: {
    forceRefresh?: boolean;
}) => Promise<AwsCredentials>;

// The clients to use right now. Call it for every request, never keep the
// result: it changes when credentials are refreshed.
export type S3Clients = () => { client: S3Client; presignClient: S3Client };

// Credentials are refreshed this long before they expire. A presigned URL
// stops working when the credentials that signed it expire, so this must be
// longer than the longest URL lifetime (PART_URL_TTL, 15 min by default).
export const REFRESH_MARGIN_MS = 20 * 60 * 1000;
const RETRY_MS = 30 * 1000;

export function hasStaticKeys(
    env: Record<string, string | undefined>,
): boolean {
    return Boolean(env.S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID);
}

// Clients built from credentials that `provider` returns, rebuilt
// REFRESH_MARGIN_MS before they expire. Region, endpoint and bucket still
// come from the S3_* variables. Credentials without an expiry are never
// refreshed. A failed refresh keeps the current clients and retries.
export async function refreshingS3Clients({
    provider = defaultProvider() as CredentialProvider,
    publicEndpoint,
    log,
    refreshMarginMs = REFRESH_MARGIN_MS,
    retryMs = RETRY_MS,
    now = Date.now,
}: {
    provider?: CredentialProvider;
    publicEndpoint?: string;
    log?: Logger;
    refreshMarginMs?: number;
    retryMs?: number;
    now?: () => number;
} = {}): Promise<{ clients: S3Clients; stop(): void }> {
    const build = (credentials: AwsCredentials) => {
        const auth = {
            accessKeyId: credentials.accessKeyId,
            secretAccessKey: credentials.secretAccessKey,
            sessionToken: credentials.sessionToken,
        };
        const client = new S3Client(auth);
        return {
            client,
            presignClient: publicEndpoint
                ? new S3Client({ ...auth, endpoint: publicEndpoint })
                : client,
        };
    };

    let credentials = await provider();
    let current = build(credentials);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const schedule = (delay: number) => {
        if (stopped) return;
        timer = setTimeout(refresh, delay);
        // A pending refresh must not keep the process alive on shutdown.
        timer.unref?.();
    };

    // Waits until refreshMarginMs before expiry, but at least retryMs, so
    // credentials that are already inside the margin don't spin.
    const scheduleFor = (next: AwsCredentials) => {
        if (!next.expiration) return;
        const due = next.expiration.getTime() - refreshMarginMs - now();
        schedule(Math.max(due, retryMs));
    };

    async function refresh() {
        try {
            const next = await provider({ forceRefresh: true });
            credentials = next;
            current = build(next);
            log?.info("s3 credentials refreshed", {
                expiresAt: next.expiration?.toISOString(),
            });
            scheduleFor(next);
        } catch (error) {
            log?.warn("s3 credentials refresh failed", {
                error: String(error),
                expiresAt: credentials.expiration?.toISOString(),
            });
            schedule(retryMs);
        }
    }

    scheduleFor(credentials);
    return {
        clients: () => current,
        stop() {
            stopped = true;
            clearTimeout(timer);
        },
    };
}
