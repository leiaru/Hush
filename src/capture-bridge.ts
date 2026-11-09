import { readCaptureDiagnostic } from "./capture-diagnostic";

// One private port per explicit capture. No plaintext, session keys, or jobs are
// persisted. Losing either end cancels the page-side traversal.
export function installCaptureBridge(trusted: (sender: chrome.runtime.MessageSender) => boolean, prepare: (tabId: number) => Promise<unknown>): void {
  chrome.runtime.onConnect.addListener(owner => {
    if (owner.name !== "HUSH_CAPTURE") return;
    if (!trusted(owner.sender ?? {})) { owner.disconnect(); return; }
    let child: chrome.runtime.Port | null = null;
    let closed = false; let started = false;
    const close = () => { if (closed) return; closed = true; child?.disconnect(); owner.disconnect(); };
    const fail = (error: unknown) => {
      if (closed) return;
      owner.postMessage({ type: "ERROR", error: error instanceof Error ? error.message : "Capture connection failed. Nothing was saved." });
      close();
    };
    owner.onDisconnect.addListener(close);
    owner.onMessage.addListener((input: unknown) => {
      if (!input || typeof input !== "object") { fail(new Error("Invalid capture request.")); return; }
      const message = input as Record<string, unknown>;
      if (message.type === "CANCEL") { close(); return; }
      if (started || message.type !== "START" || typeof message.tabId !== "number" || !Number.isSafeInteger(message.tabId) || message.tabId < 0) { fail(new Error("Invalid capture request.")); return; }
      started = true;
      void (async () => {
        await prepare(message.tabId as number);
        if (closed) return;
        child = chrome.tabs.connect(message.tabId as number, { name: "HUSH_CAPTURE", frameId: 0 });
        child.onMessage.addListener(value => {
          if (closed) return;
          if (!value || !["PROGRESS", "DONE", "ERROR"].includes(value.type)) { fail(new Error("Invalid capture response.")); return; }
          owner.postMessage(value.type === "ERROR" ? {
            type: "ERROR", error: typeof value.error === "string" ? value.error : "Capture failed. Nothing was saved.",
            diagnostic: readCaptureDiagnostic(value.diagnostic),
          } : value);
          if (value.type !== "PROGRESS") close();
        });
        child.onDisconnect.addListener(() => {
          const detail = chrome.runtime.lastError?.message;
          if (!closed) fail(new Error(detail ? `Capture disconnected: ${detail}. Nothing was saved.` : "Capture disconnected. Nothing was saved; reopen Hush and retry."));
        });
        child.postMessage({ type: "START" });
      })().catch(fail);
    });
  });
}
