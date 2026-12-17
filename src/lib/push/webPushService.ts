/**
 * Server-side Web Push delivery (VAPID). Keys come from the environment:
 * `NEXT_PUBLIC_VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, and `VAPID_SUBJECT`
 * (`mailto:` or `https:` contact URL). Generate a key pair once with
 * `npx web-push generate-vapid-keys`.
 */

export interface WebPushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

type WebPushEnv = Record<string, string | undefined>;

export function getWebPushConfig(env: WebPushEnv = process.env): WebPushConfig | null {
  const publicKey = (env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "").trim();
  const privateKey = (env.VAPID_PRIVATE_KEY ?? "").trim();
  const subject = (env.VAPID_SUBJECT ?? "").trim();
  if (!publicKey || !privateKey || !subject) return null;
  // web-push rejects any other subject scheme when signing the VAPID header.
  if (!/^(mailto:|https:\/\/)/i.test(subject)) return null;
  return { publicKey, privateKey, subject };
}

export function isWebPushConfigured(env: WebPushEnv = process.env): boolean {
  return getWebPushConfig(env) !== null;
}

/** Public key handed to `pushManager.subscribe`; `null` while push is not configured. */
export function getPublicVapidKey(env: WebPushEnv = process.env): string | null {
  return getWebPushConfig(env)?.publicKey ?? null;
}

/** Subscription fields needed to encrypt a message for one browser. */
export interface WebPushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** JSON body read by `public/sw.js` in its `push` handler. */
export interface WebPushPayload {
  title: string;
  body: string;
  /** Same-origin path opened when the notification is clicked. */
  url: string;
  /** Notifications with the same tag replace each other on the device. */
  tag?: string;
}

export interface WebPushSendOptions {
  vapidDetails: WebPushConfig;
  /** Seconds the push service keeps an undelivered message. */
  TTL: number;
  /** Socket timeout in milliseconds. */
  timeout: number;
}

/**
 * Signature of `web-push`'s `sendNotification`. Tests inject a fake so no
 * request leaves the process; it rejects with an error carrying `statusCode`
 * when the push service answers outside 2xx.
 */
export type WebPushSender = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payload: string,
  options: WebPushSendOptions
) => Promise<{ statusCode: number }>;

export type WebPushSendResult =
  | { ok: true; statusCode: number }
  /** `expired` is true for 404/410: the browser unsubscribed and the row should be deleted. */
  | { ok: false; expired: boolean; statusCode: number | null };

const DEFAULT_TTL_SECONDS = 60 * 60;
const SEND_TIMEOUT_MS = 10_000;

/** Loaded on first use so modules that only build payloads never pull in the library. */
const defaultSender: WebPushSender = async (subscription, payload, options) => {
  const webPush = await import("web-push");
  return webPush.sendNotification(subscription, payload, options);
};

function readStatusCode(error: unknown): number | null {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) {
    return null;
  }
  const { statusCode } = error;
  return typeof statusCode === "number" ? statusCode : null;
}

/** Deliver one payload to one subscription. Never throws. */
export async function sendWebPushNotification(
  target: WebPushTarget,
  payload: WebPushPayload,
  options: {
    config: WebPushConfig;
    sender?: WebPushSender;
    ttlSeconds?: number;
  }
): Promise<WebPushSendResult> {
  const sender = options.sender ?? defaultSender;
  try {
    const result = await sender(
      { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
      JSON.stringify(payload),
      {
        vapidDetails: options.config,
        TTL: Math.max(0, Math.round(options.ttlSeconds ?? DEFAULT_TTL_SECONDS)),
        timeout: SEND_TIMEOUT_MS,
      }
    );
    return { ok: true, statusCode: result.statusCode };
  } catch (error) {
    const statusCode = readStatusCode(error);
    return {
      ok: false,
      expired: statusCode === 404 || statusCode === 410,
      statusCode,
    };
  }
}
