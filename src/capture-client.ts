import type { CaptureProgress, CaptureResult } from "./collect";
import { readCaptureDiagnostic } from "./capture-diagnostic";
import { MAX_CAPTURE_TRANSFER_BYTES } from "./schema";
import { isJsonFrame, JsonReader } from "./transfer";
export class CaptureFailure extends Error {
  readonly diagnostic;
  constructor(message: string, diagnostic: unknown) {
    super(message);
    this.name = "CaptureFailure";
    this.diagnostic = readCaptureDiagnostic(diagnostic);
  }
}

export function startCapture(tabId: number, progress: (value: CaptureProgress) => void, current: () => boolean = () => true): { result: Promise<CaptureResult>; cancel(): void } {
  const port = chrome.runtime.connect({ name: "HUSH_CAPTURE" });
  const reader = new JsonReader(MAX_CAPTURE_TRANSFER_BYTES);
  let settled = false, receiving = false;
  let rejectResult: (reason: Error) => void;
  const close = () => { reader.clear(); clearTimeout(timer); clearInterval(keepAlive); port.disconnect(); };
  const cancel = (error = new Error("Capture cancelled. Nothing was saved.")) => {
    if (!settled) { settled = true; rejectResult(error); close(); }
  };
  const timer = setTimeout(() => cancel(new Error("Capture timed out. Nothing was saved.")), 240_000);
  // An open port alone does not keep an MV3 worker alive during quiet image copying.
  // This capture-owned traffic neither renews authentication nor changes its deadline.
  const keepAlive = setInterval(() => {
    if (settled) return;
    try {
      if (!current()) { cancel(); return; }
      port.postMessage({ type: "KEEPALIVE" });
    } catch (error) { cancel(error instanceof Error ? error : new Error("Capture connection failed. Nothing was saved.")); }
  }, 10_000);
  const result = new Promise<CaptureResult>((resolve, reject) => {
    rejectResult = reject;
    const accept = (value: CaptureResult) => { if (!current()) throw new Error("Capture cancelled. Nothing was saved."); settled = true; resolve(value); close(); };
    port.onMessage.addListener(message => {
      if (settled) return;
      try {
        if (!current()) { cancel(); return; }
        if (isJsonFrame(message)) {
          receiving = true;
          const received = reader.push(message);
          port.postMessage({ type: "JSON_ACK", seq: message.seq });
          if (received.done) accept(received.value as CaptureResult);
        } else if (message?.type === "PROGRESS" && !receiving) {
          if (["starting", "earlier", "verifying"].includes(message.value?.phase) && Number.isSafeInteger(message.value?.count) && message.value.count >= 0 && message.value.count <= 2000) progress(message.value);
        } else if (message?.type === "DONE" && !receiving) {
          accept(message.value);
        } else if (message?.type === "ERROR") {
          cancel(new CaptureFailure(typeof message.error === "string" ? message.error : "Capture failed. Nothing was saved.", message.diagnostic));
        } else throw new Error("Invalid capture response. Nothing was saved.");
      } catch (error) { cancel(error instanceof Error ? error : new Error("Capture failed. Nothing was saved.")); }
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message;
      cancel(new Error(detail ? `Capture disconnected: ${detail}` : "Capture disconnected. Nothing was saved; reopen Hush and retry."));
    });
    port.postMessage({ type: "START", tabId });
  });
  return { result, cancel: () => cancel() };
}
