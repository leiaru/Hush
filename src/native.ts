import { base64ToBytes } from "./schema";
import { uuid } from "./settings";

export const NATIVE_HOST = "com.hush.companion";
type Operation = "status" | "enroll" | "unlock" | "remove";
interface Port {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (value: unknown) => void): void; removeListener(listener: (value: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void; removeListener(listener: () => void): void };
}
export interface NativeResult { available?: boolean; reason?: string; secret?: Uint8Array }
const errors: Record<string, string> = {
  cancelled: "Touch ID was cancelled. Passphrase unlock is still available.",
  unavailable: "Touch ID is unavailable. Check the signed Hush Mac companion and your Mac's Touch ID settings, or use your passphrase.",
  not_enrolled: "This Touch ID enrollment is unavailable or your fingerprints changed. Use your passphrase and set it up again.",
  denied: "Touch ID did not authorize access. Use your passphrase or try again.",
  invalid_origin: "The companion is not configured for this Hush extension ID.",
  invalid_request: "The Hush companion protocol did not match. Check that the companion is up to date.",
  internal: "The Hush Mac companion could not complete this operation. Use your passphrase.",
};
/** A page-owned port, not a service-worker key broker. Disconnect/lock/timeout
 * destroys the request; no late native reply may authenticate another view. */
export function nativeRequest(op: Operation, binding: { vaultId: string; enrollmentId: string } | null, signal: AbortSignal,
  connect: () => Port = () => chrome.runtime.connectNative(NATIVE_HOST), lastError = () => chrome.runtime.lastError?.message,
): Promise<NativeResult> {
  if ((op !== "status" && (!binding || !/^[0-9a-f]{64}$/.test(binding.vaultId) || !uuid(binding.enrollmentId))) || (op === "status" && binding)) return Promise.reject(new Error("Invalid Touch ID request."));
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("Touch ID was cancelled.")); return; }
    let port: Port;
    try { port = connect(); } catch { reject(new Error("Install and configure the signed Hush Mac companion first. Passphrase unlock is still available.")); return; }
    const id = crypto.randomUUID(); let settled = false;
    const finish = (error?: Error, value?: NativeResult) => {
      if (settled) { value?.secret?.fill(0); return; }
      settled = true; clearTimeout(timer); signal.removeEventListener("abort", abort);
      port.onMessage.removeListener(message); port.onDisconnect.removeListener(disconnected);
      try { port.disconnect(); } catch { /* Already disconnected. */ }
      if (error) reject(error); else resolve(value ?? {});
    };
    const abort = () => finish(new Error("Touch ID was cancelled."));
    const disconnected = () => {
      // Consume Chrome's error without displaying/logging transport payloads.
      lastError(); finish(new Error("The Hush Mac companion disconnected or is not installed. Your vault was not unlocked; use your passphrase."));
    };
    const message = (input: unknown) => {
      try {
        if (!input || typeof input !== "object" || Array.isArray(input) || JSON.stringify(input).length > 16_384) throw new Error();
        const reply = input as Record<string, unknown>;
        if (reply.v !== 1 || reply.id !== id || typeof reply.ok !== "boolean") throw new Error();
        if (!reply.ok) { finish(new Error(errors[String(reply.code)] ?? errors.internal)); return; }
        const fields = Object.keys(reply).sort().join();
        if (op === "status") {
          if ((fields !== "available,id,ok,v" && fields !== "available,id,ok,reason,v") || typeof reply.available !== "boolean" || (reply.reason !== undefined && (typeof reply.reason !== "string" || reply.reason.length > 256))) throw new Error();
          finish(undefined, { available: reply.available, reason: reply.reason as string | undefined });
        } else if (op === "remove") {
          if (fields !== "id,ok,v") throw new Error(); finish(undefined, {});
        } else {
          if (fields !== "id,key,ok,v" || typeof reply.key !== "string" || reply.key.length !== 44) throw new Error();
          const secret = base64ToBytes(reply.key); reply.key = "";
          if (secret.length !== 32) { secret.fill(0); throw new Error(); }
          finish(undefined, { secret });
        }
      } catch { finish(new Error("The companion returned an invalid response. Nothing was unlocked; use your passphrase.")); }
    };
    const timer = setTimeout(() => finish(new Error("Touch ID timed out. Nothing was unlocked; use your passphrase or try again.")), 120_000);
    port.onMessage.addListener(message); port.onDisconnect.addListener(disconnected); signal.addEventListener("abort", abort, { once: true });
    try { port.postMessage({ v: 1, id, op, ...(binding ? { vaultId: binding.vaultId, enrollmentId: binding.enrollmentId } : {}) }); }
    catch { finish(new Error("Could not contact the Hush Mac companion. Use your passphrase.")); }
  });
}
