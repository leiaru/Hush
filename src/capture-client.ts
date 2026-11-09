import type { CaptureProgress, CaptureResult } from "./collect";
import { readCaptureDiagnostic } from "./capture-diagnostic";

export class CaptureFailure extends Error {
  readonly diagnostic;
  constructor(message: string, diagnostic: unknown) {
    super(message);
    this.name = "CaptureFailure";
    this.diagnostic = readCaptureDiagnostic(diagnostic);
  }
}

export function startCapture(tabId: number, progress: (value: CaptureProgress) => void): { result: Promise<CaptureResult>; cancel(): void } {
  const port = chrome.runtime.connect({ name: "HUSH_CAPTURE" });
  let settled = false;
  let rejectResult: (reason: Error) => void;
  const result = new Promise<CaptureResult>((resolve, reject) => {
    rejectResult = reject;
    port.onMessage.addListener(message => {
      if (settled) return;
      if (message?.type === "PROGRESS") {
        if (["starting", "earlier", "verifying"].includes(message.value?.phase) && Number.isSafeInteger(message.value?.count) && message.value.count >= 0 && message.value.count <= 2000) progress(message.value);
      } else if (message?.type === "DONE") {
        settled = true; resolve(message.value); port.disconnect();
      } else if (message?.type === "ERROR") {
        settled = true; reject(new CaptureFailure(typeof message.error === "string" ? message.error : "Capture failed. Nothing was saved.", message.diagnostic)); port.disconnect();
      }
    });
    port.onDisconnect.addListener(() => {
      const detail = chrome.runtime.lastError?.message;
      if (!settled) { settled = true; reject(new Error(detail ? `Capture disconnected: ${detail}` : "Capture disconnected. Nothing was saved; reopen Hush and retry.")); }
    });
    port.postMessage({ type: "START", tabId });
  });
  return { result, cancel() {
    if (settled) return;
    settled = true; port.disconnect(); rejectResult(new Error("Capture cancelled. Nothing was saved."));
  } };
}
