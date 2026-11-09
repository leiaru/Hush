import { validateHandoff } from "./handoff";
import type { EncryptedViewState } from "./handoff";

function trustedView(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id || !sender.url) return false;
  const url = new URL(sender.url);
  return url.origin === new URL(chrome.runtime.getURL("/")).origin && url.pathname === "/vault.html";
}

export function configureView(navigate: () => void): void {
  const full = new URLSearchParams(location.search).get("view") === "full";
  document.body.classList.toggle("full", full);
  const button = document.getElementById("expand") as HTMLButtonElement;
  button.textContent = full ? "↙" : "↗";
  button.title = full ? "Return to toolbar popup" : "Open the full vault";
  button.setAttribute("aria-label", button.title);
  button.addEventListener("click", navigate);
}

// A ready/accepted handshake delivers ONLY ciphertext. No background draft store,
// URL payload, key transfer or shared unlock session is involved.
export async function changeView(full: boolean, sourceTab: number | null, token: string, envelope: EncryptedViewState | null, signal: AbortSignal): Promise<void> {
  let targetTab: number | undefined;
  let originTab: number | undefined;
  let acceptedDocument: string | undefined;
  let committed = false;
  let resolveAccepted!: () => void;
  let rejectAccepted!: (reason: Error) => void;
  const accepted = new Promise<void>((resolve, reject) => { resolveAccepted = resolve; rejectAccepted = reject; });
  void accepted.catch(() => undefined); // The launch can fail before awaiting the handshake.
  const cancel = () => rejectAccepted(new Error("View change cancelled. Your preview was not saved."));
  const timer = setTimeout(() => rejectAccepted(new Error("The new Hush view did not become ready. Your preview is still in the original view.")), 15_000);
  const listener = (message: unknown, sender: chrome.runtime.MessageSender, respond: (value: unknown) => void): void => {
    if (!message || typeof message !== "object" || !trustedView(sender) || signal.aborted) return;
    const value = message as Record<string, unknown>;
    if (value.token !== token || new URL(sender.url!).searchParams.get("handoff") !== token) return;
    // documentId is optional for extension popup senders. The fallback is still
    // bound to this extension's vault page and the unguessable destination URL.
    const identity = sender.documentId ?? sender.url!;
    if (value.type === "VIEW_READY") {
      if (acceptedDocument && acceptedDocument !== identity) return;
      acceptedDocument = identity;
      respond({ ok: true, envelope });
    } else if (value.type === "VIEW_ACCEPTED" && acceptedDocument === identity) {
      respond({ ok: true }); resolveAccepted();
    }
  };
  chrome.runtime.onMessage.addListener(listener);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (signal.aborted) throw new Error("View change cancelled.");
    const ownTab = await chrome.tabs.getCurrent(); originTab = ownTab?.id;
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
    await accepted;
    if (signal.aborted) throw new Error("View change cancelled.");
    // Closing the source normally clears its key. It must not revoke a completed
    // encrypted handoff when pagehide fires during the following activation/close.
    committed = true; signal.removeEventListener("abort", cancel);
    if (targetTab !== undefined) await chrome.tabs.update(targetTab, { active: true });
    if (ownTab?.id !== undefined) await chrome.tabs.remove(ownTab.id);
    else window.close();
  } catch (error) {
    void chrome.runtime.sendMessage({ type: "VIEW_ABORT", token }).catch(() => undefined);
    if (targetTab !== undefined) { try { await chrome.tabs.remove(targetTab); } catch { /* Already closed. */ } }
    if (full && originTab !== undefined) { try { await chrome.tabs.update(originTab, { active: true }); } catch { /* Source view closed. */ } }
    throw error;
  } finally {
    clearTimeout(timer); chrome.runtime.onMessage.removeListener(listener); signal.removeEventListener("abort", cancel);
    if (!committed && signal.aborted) void chrome.runtime.sendMessage({ type: "VIEW_ABORT", token }).catch(() => undefined);
  }
}

export async function receiveViewState(token: string, salt: string | null, accept: (value: EncryptedViewState | null) => void, revoke: () => void): Promise<boolean> {
  let revoked = false;
  const listener = (message: unknown, sender: chrome.runtime.MessageSender): void => {
    if (trustedView(sender) && message && typeof message === "object" && (message as Record<string, unknown>).type === "VIEW_ABORT" && (message as Record<string, unknown>).token === token) {
      revoked = true; revoke();
    }
  };
  chrome.runtime.onMessage.addListener(listener);
  window.addEventListener("pagehide", () => chrome.runtime.onMessage.removeListener(listener), { once: true });
  try {
    const result = await chrome.runtime.sendMessage({ type: "VIEW_READY", token });
    if (!result?.ok || revoked) throw new Error("The original Hush view is no longer available. No preview was transferred.");
    const envelope = result.envelope === null ? null : validateHandoff(result.envelope, token, salt ?? "");
    if (revoked) throw new Error("View change cancelled.");
    accept(envelope);
    const ack = await chrome.runtime.sendMessage({ type: "VIEW_ACCEPTED", token });
    if (!ack?.ok || revoked) { revoke(); throw new Error("View change cancelled. No preview was saved."); }
    return envelope !== null;
  } finally {
    // Don't leave a stale handoff token in bookmarks or a later popup reopening.
    const url = new URL(location.href); url.searchParams.delete("handoff"); history.replaceState(null, "", url);
  }
}
