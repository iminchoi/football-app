/**
 * Browser-side Web Push helpers: register `/sw.js`, subscribe with the server's
 * VAPID public key, and unsubscribe. Every function is safe to call during
 * server rendering or in node tests, where push is reported as unsupported.
 */

const SERVICE_WORKER_URL = "/sw.js";

export function isBrowserPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/** Decode a base64url VAPID key into the bytes `pushManager.subscribe` expects. */
export function vapidKeyToBytes(base64Url: string): Uint8Array<ArrayBuffer> {
  const padded = base64Url + "=".repeat((4 - (base64Url.length % 4)) % 4);
  const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function sameBytes(a: ArrayBuffer | null, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  const view = new Uint8Array(a);
  return view.every((value, i) => value === b[i]);
}

export async function getExistingPushSubscription(): Promise<PushSubscription | null> {
  if (!isBrowserPushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/**
 * Register the service worker and return a subscription for `vapidPublicKey`.
 * A subscription made with a different (rotated) key is replaced.
 * Call only after `Notification.permission` is `"granted"`.
 */
export async function subscribeBrowserPush(vapidPublicKey: string): Promise<PushSubscription> {
  await navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: "/" });
  const registration = await navigator.serviceWorker.ready;
  const applicationServerKey = vapidKeyToBytes(vapidPublicKey);
  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    if (sameBytes(existing.options.applicationServerKey, applicationServerKey)) {
      return existing;
    }
    await existing.unsubscribe();
  }
  return registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey,
  });
}

/**
 * Drop this browser's subscription. The push service then answers 404/410 and
 * the server deletes the stored row on its next send. Never throws.
 */
export async function unsubscribeBrowserPush(): Promise<void> {
  try {
    const existing = await getExistingPushSubscription();
    await existing?.unsubscribe();
  } catch {
    // Best effort: a failed unsubscribe leaves the row to the 404/410 cleanup.
  }
}
