import { MAX_HANDOFF_TRANSFER_BYTES, validateHandoff } from "./handoff";
import type { EncryptedViewState } from "./handoff";
import { JsonReader, JsonWriter } from "./transfer";

function trustedView(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id || !sender.url || (sender.frameId !== undefined && sender.frameId !== 0)) return false;
  const url = new URL(sender.url), own = new URL(chrome.runtime.getURL("/"));
  return url.protocol === own.protocol && url.host === own.host && url.pathname === "/vault.html";
}

export function configureView(navigate: () => void): void {
  const full = new URLSearchParams(location.search).get("view") === "full";
  document.body.classList.toggle("full", full);
  const button = document.getElementById("expand") as HTMLButtonElement;
  document.getElementById("view-arrow")!.setAttribute("d", full ? "M17 7 7 17M7 7v10h10" : "M7 17 17 7M7 7h10v10");
  button.title = full ? "Return to toolbar popup" : "Open the full vault";
  button.setAttribute("aria-label", button.title);
  button.addEventListener("click", navigate);
}

// Direct, token/document-bound encrypted chunks. The original view remains the
// owner until the complete envelope is acknowledged; the worker never stores it.
export async function changeView(full: boolean, sourceTab: number | null, token: string, envelope: EncryptedViewState | null, signal: AbortSignal, current: () => boolean = () => true): Promise<void> {
  const check = () => { if (signal.aborted || !current()) throw new Error("View change cancelled. Your preview was not saved."); };
  check();
  const writer = new JsonWriter(envelope, MAX_HANDOFF_TRANSFER_BYTES);
  let targetTab: number | undefined;
  let originTab: number | undefined;
  let acceptedDocument: string | undefined;
  let nextSequence = 0, delivered = false, committed = false;
  let resolveAccepted!: () => void;
  let rejectAccepted!: (reason: Error) => void;
  const accepted = new Promise<void>((resolve, reject) => { resolveAccepted = resolve; rejectAccepted = reject; });
  void accepted.catch(() => undefined);
  const cancel = () => rejectAccepted(new Error("View change cancelled. Your preview was not saved."));
  let timer = setTimeout(() => rejectAccepted(new Error("The new Hush view did not become ready. Your preview is still in the original view.")), 15_000);
  const listener = (message: unknown, sender: chrome.runtime.MessageSender, respond: (value: unknown) => void): void => {
    if (!message || typeof message !== "object" || !trustedView(sender) || signal.aborted) return;
    const value = message as Record<string, unknown>;
    if (value.token !== token || new URL(sender.url!).searchParams.get("handoff") !== token) return;
    const identity = sender.documentId ?? sender.url!;
    if (acceptedDocument && acceptedDocument !== identity) return;
    try {
      check();
      if (value.type === "VIEW_READY") {
        if (acceptedDocument) throw new Error("The preview transfer was already started.");
        acceptedDocument = identity;
        clearTimeout(timer);
        timer = setTimeout(() => rejectAccepted(new Error("The preview transfer timed out. Your preview is still in the original view.")), 120_000);
        const frame = writer.next(); nextSequence = 1;
        respond({ ok: true, frame });
      } else if (value.type === "VIEW_CHUNK" && acceptedDocument === identity) {
        if (delivered || value.seq !== nextSequence) throw new Error("Invalid preview transfer order.");
        const frame = writer.next(); nextSequence++; delivered = frame.type === "JSON_END";
        respond({ ok: true, frame });
      } else if (value.type === "VIEW_ACCEPTED" && acceptedDocument === identity) {
        if (!delivered) throw new Error("The preview transfer is incomplete.");
        respond({ ok: true }); resolveAccepted();
      }
    } catch (error) {
      respond({ ok: false }); rejectAccepted(error instanceof Error ? error : new Error("View change failed."));
    }
  };
  chrome.runtime.onMessage.addListener(listener);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    check();
    const ownTab = await chrome.tabs.getCurrent(); originTab = ownTab?.id;
    check();
    if (full) {
      if (sourceTab === null) throw new Error("Open Hush from a chat to return to its toolbar popup. Your preview is still here.");
      const result = await chrome.runtime.sendMessage({ type: "OPEN_TOOLBAR", tabId: sourceTab, token });
      if (!result?.ok) throw new Error(result?.error || "Could not open the toolbar popup. Your preview is still here.");
    } else {
      const query = new URLSearchParams({ view: "full", handoff: token });
      if (sourceTab !== null) query.set("sourceTab", String(sourceTab));
      const tab = await chrome.tabs.create({ url: chrome.runtime.getURL(`vault.html?${query}`), active: false });
      targetTab = tab.id;
    }
    await accepted; check();
    // Normal source closure must not revoke the independently authenticated handoff.
    committed = true; signal.removeEventListener("abort", cancel);
    if (targetTab !== undefined) await chrome.tabs.update(targetTab, { active: true });
    check();
    if (ownTab?.id !== undefined) await chrome.tabs.remove(ownTab.id);
    else window.close();
  } catch (error) {
    void chrome.runtime.sendMessage({ type: "VIEW_ABORT", token }).catch(() => undefined);
    if (targetTab !== undefined) { try { await chrome.tabs.remove(targetTab); } catch { /* Already closed. */ } }
    if (full && originTab !== undefined) { try { await chrome.tabs.update(originTab, { active: true }); } catch { /* Source view closed. */ } }
    throw error;
  } finally {
    writer.clear(); clearTimeout(timer); chrome.runtime.onMessage.removeListener(listener); signal.removeEventListener("abort", cancel);
    if (!committed && signal.aborted) void chrome.runtime.sendMessage({ type: "VIEW_ABORT", token }).catch(() => undefined);
  }
}

export async function receiveViewState(token: string, salt: string | null, accept: (value: EncryptedViewState | null) => void, revoke: () => void, current: () => boolean = () => true): Promise<boolean> {
  let revoked = false;
  const reader = new JsonReader(MAX_HANDOFF_TRANSFER_BYTES);
  let rejectCancelled!: (error: Error) => void;
  const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
  void cancelled.catch(() => undefined);
  const cancel = () => { revoked = true; reader.clear(); rejectCancelled(new Error("View change cancelled.")); revoke(); };
  const listener = (message: unknown, sender: chrome.runtime.MessageSender): void => {
    if (trustedView(sender) && message && typeof message === "object" && (message as Record<string, unknown>).type === "VIEW_ABORT" && (message as Record<string, unknown>).token === token) cancel();
  };
  const check = () => { if (revoked || !current()) throw new Error("View change cancelled."); };
  const request = async (message: object) => {
    check(); const result = await Promise.race([chrome.runtime.sendMessage(message), cancelled]); check();
    if (!result?.ok) throw new Error("The original Hush view is no longer available. No preview was transferred.");
    return result;
  };
  chrome.runtime.onMessage.addListener(listener);
  const pagehide = () => { chrome.runtime.onMessage.removeListener(listener); cancel(); };
  window.addEventListener("pagehide", pagehide, { once: true });
  const timer = setTimeout(cancel, 120_000);
  let accepted = false;
  try {
    let response = await request({ type: "VIEW_READY", token });
    let sequence = 1;
    let received = reader.push(response.frame);
    while (!received.done) {
      response = await request({ type: "VIEW_CHUNK", token, seq: sequence++ });
      received = reader.push(response.frame);
    }
    const envelope = received.value === null ? null : validateHandoff(received.value, token, salt ?? "");
    check(); accept(envelope);
    try { await request({ type: "VIEW_ACCEPTED", token }); }
    catch (error) { revoke(); throw error; }
    accepted = true;
    return envelope !== null;
  } finally {
    // Settle the shared cancellation branch so completed races cannot retain
    // earlier encrypted chunk responses until this view eventually closes.
    rejectCancelled(new Error("View transfer finished."));
    reader.clear(); clearTimeout(timer);
    if (!accepted) { chrome.runtime.onMessage.removeListener(listener); window.removeEventListener("pagehide", pagehide); }
    const url = new URL(location.href); url.searchParams.delete("handoff"); history.replaceState(null, "", url);
  }
}
