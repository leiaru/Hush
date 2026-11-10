import { MAX_VAULT_BYTES } from "./schema";
import type { createVaultStore } from "./store";
import { isJsonFrame, JsonReader, sendJson } from "./transfer";

const MAX_BYTES = MAX_VAULT_BYTES + 4096;
const cancelled = () => new Error("Local vault operation cancelled.");

export function requestVault(input: { type: "READ_VAULT" } | { type: "COMMIT_VAULT"; vault: unknown; expectedRevision: string | null }, current: () => boolean) {
  const port = chrome.runtime.connect({ name: "HUSH_VAULT" });
  const reader = new JsonReader(MAX_BYTES);
  const controller = new AbortController();
  let settled = false;
  let rejectResult!: (error: Error) => void;
  let timer: ReturnType<typeof setTimeout>;
  const close = () => { reader.clear(); controller.abort(); clearTimeout(timer); port.disconnect(); };
  const cancel = (error = cancelled()) => { if (!settled) { settled = true; rejectResult(error); close(); } };
  const result = new Promise<unknown>((resolve, reject) => {
    rejectResult = reject;
    port.onDisconnect.addListener(() => { void chrome.runtime.lastError; cancel(new Error("Local vault connection closed. Reopen Hush; no partial vault was written.")); });
    port.onMessage.addListener(message => {
      if (settled || message?.type === "JSON_ACK") return;
      try {
        if (!current()) throw cancelled();
        if (message?.type === "ERROR") throw new Error(typeof message.error === "string" ? message.error : "Local vault operation failed.");
        const received = reader.push(message);
        port.postMessage({ type: "JSON_ACK", seq: message.seq });
        if (!received.done) return;
        const response = received.value as { ok?: boolean; value?: unknown; revision?: unknown };
        if (!response?.ok) throw new Error("Invalid local vault response.");
        if (input.type === "COMMIT_VAULT" && response.revision !== (input.vault as { revision?: unknown })?.revision) throw new Error("Invalid vault commit acknowledgment.");
        if (!current()) throw cancelled();
        settled = true; resolve(input.type === "COMMIT_VAULT" ? input.vault : response.value); close();
      } catch (error) { cancel(error instanceof Error ? error : cancelled()); }
    });
    timer = setTimeout(() => cancel(new Error("Local vault transfer timed out. Reopen Hush to check its state.")), 180_000);
    void sendJson(port, input, MAX_BYTES, current, controller.signal).catch(cancel);
  });
  return { result, cancel: () => cancel() };
}

export function installVaultTransfer(trusted: (sender: chrome.runtime.MessageSender) => boolean, store: ReturnType<typeof createVaultStore>): void {
  const active = new Set<chrome.runtime.Port>();
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== "HUSH_VAULT") return;
    if (!trusted(port.sender ?? {}) || active.size >= 4) { port.disconnect(); return; }
    active.add(port);
    const reader = new JsonReader(MAX_BYTES);
    const controller = new AbortController();
    let closed = false, received = false;
    const close = () => {
      if (closed) return;
      closed = true; reader.clear(); controller.abort(); clearTimeout(timer); active.delete(port); port.disconnect();
    };
    const fail = (error: unknown) => {
      if (!closed) {
        try { port.postMessage({ type: "ERROR", error: error instanceof Error ? error.message : "Local vault operation failed." }); }
        catch { /* The peer may have closed before its disconnect event arrives. */ }
        finally { close(); }
      }
    };
    const timer = setTimeout(() => fail(new Error("Local vault transfer timed out.")), 180_000);
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(message => {
      if (closed || message?.type === "JSON_ACK") return;
      try {
        if (received || !isJsonFrame(message)) throw new Error("Invalid local vault request.");
        const result = reader.push(message);
        port.postMessage({ type: "JSON_ACK", seq: message.seq });
        if (!result.done) return;
        received = true;
        const request = result.value as Record<string, unknown>;
        if (!request || typeof request !== "object" || Array.isArray(request)) throw new Error("Invalid local vault request.");
        void (async () => {
          let response: unknown;
          if (request.type === "READ_VAULT" && Object.keys(request).length === 1) response = { ok: true, value: await store.read() };
          else if (request.type === "COMMIT_VAULT" && Object.keys(request).sort().join(" ") === "expectedRevision type vault" &&
            (request.expectedRevision === null || (typeof request.expectedRevision === "string" && request.expectedRevision.length <= 36))) {
            const saved = await store.commit(request.vault, request.expectedRevision, () => !closed);
            response = { ok: true, revision: saved.revision };
          } else throw new Error("Invalid local vault request.");
          if (!closed) await sendJson(port, response, MAX_BYTES, () => !closed, controller.signal);
          close();
        })().catch(fail);
      } catch (error) { fail(error); }
    });
  });
}
