import { readCaptureDiagnostic } from "./capture-diagnostic";
import { MAX_CAPTURE_TRANSFER_BYTES } from "./schema";
import { isJsonFrame, JsonReader } from "./transfer";

// One private port per explicit capture. Payload chunks are validated and forwarded,
// never assembled or persisted by the worker. Disconnect cancels the source job.
export function installCaptureBridge(trusted: (sender: chrome.runtime.MessageSender) => boolean, prepare: (tabId: number) => Promise<unknown>): void {
  chrome.runtime.onConnect.addListener(owner => {
    if (owner.name !== "HUSH_CAPTURE") return;
    if (!trusted(owner.sender ?? {})) { owner.disconnect(); return; }
    let child: chrome.runtime.Port | null = null;
    let closed = false, started = false, streaming = false, complete = false;
    let awaiting: number | null = null;
    const relay = new JsonReader(MAX_CAPTURE_TRANSFER_BYTES, false);
    const close = () => { if (closed) return; closed = true; relay.clear(); clearTimeout(timer); child?.disconnect(); owner.disconnect(); };
    const fail = (error: unknown) => {
      if (closed) return;
      try { owner.postMessage({ type: "ERROR", error: error instanceof Error ? error.message : "Capture connection failed. Nothing was saved." }); }
      catch { /* The view may have closed before its disconnect event arrives. */ }
      finally { close(); }
    };
    const timer = setTimeout(() => fail(new Error("Capture timed out. Nothing was saved.")), 240_000);
    owner.onDisconnect.addListener(close);
    owner.onMessage.addListener((input: unknown) => {
      if (closed) return;
      if (!input || typeof input !== "object") { fail(new Error("Invalid capture request.")); return; }
      const message = input as Record<string, unknown>;
      if (message.type === "CANCEL") { close(); return; }
      if (message.type === "KEEPALIVE") {
        if (!started || Object.keys(message).length !== 1) fail(new Error("Invalid capture keepalive."));
        return;
      }
      if (message.type === "JSON_ACK") {
        if (!child || awaiting === null || message.seq !== awaiting || Object.keys(message).sort().join(" ") !== "seq type") { fail(new Error("Invalid capture acknowledgment.")); return; }
        awaiting = null;
        try { child.postMessage(message); } catch (error) { fail(error); }
        return;
      }
      if (started || message.type !== "START" || typeof message.tabId !== "number" || !Number.isSafeInteger(message.tabId) || message.tabId < 0) { fail(new Error("Invalid capture request.")); return; }
      started = true;
      void (async () => {
        await prepare(message.tabId as number);
        if (closed) return;
        child = chrome.tabs.connect(message.tabId as number, { name: "HUSH_CAPTURE", frameId: 0 });
        child.onMessage.addListener(value => {
          if (closed) return;
          try {
            if (isJsonFrame(value)) {
              if (awaiting !== null || complete) throw new Error("Invalid capture frame order.");
              streaming = true; complete = relay.push(value).done; awaiting = value.seq;
              owner.postMessage(value); return;
            }
            if (!value || !["PROGRESS", "DONE", "ERROR"].includes(value.type) || (streaming && value.type !== "ERROR")) throw new Error("Invalid capture response.");
            owner.postMessage(value.type === "ERROR" ? {
              type: "ERROR", error: typeof value.error === "string" ? value.error : "Capture failed. Nothing was saved.",
              diagnostic: readCaptureDiagnostic(value.diagnostic),
            } : value);
            if (value.type !== "PROGRESS") close();
          } catch (error) { fail(error); }
        });
        child.onDisconnect.addListener(() => {
          const detail = chrome.runtime.lastError?.message;
          if (complete && awaiting === null) close();
          else if (!closed) fail(new Error(detail ? `Capture disconnected: ${detail}. Nothing was saved.` : "Capture disconnected. Nothing was saved; reopen Hush and retry."));
        });
        child.postMessage({ type: "START" });
      })().catch(fail);
    });
  });
}
