import { captureConversation, detectMode } from "./adapters";
import { providerForUrl } from "./sites";
import { collectConversation } from "./collect";
import { MAX_CAPTURE_TRANSFER_BYTES } from "./schema";
import { sendJson } from "./transfer";
import { CaptureLayoutError } from "./capture-error";

// This state lives in Chrome's isolated world, not in the website's JavaScript.
// Reinjection replaces listeners/observers and preserves a user's dismissal.
type ContentState = { dispose(): string | null };
const scope = globalThis as typeof globalThis & { __hushContent?: ContentState };
// Manifest gating plus a runtime guard: never inspect an unrelated page.
if (providerForUrl(location.href)) {
  const dismissed = scope.__hushContent?.dispose() ?? null;
  scope.__hushContent = install(dismissed);
}

function install(dismissed: string | null): ContentState {
  let host: HTMLDivElement | null = null;
  let dismissedUrl: string | null = dismissed;
  let previousUrl = location.href;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let invalidated = false;

  function removeButton(): void { host?.remove(); host = null; }
  function retirePreviousButtons(): void {
    for (const old of document.querySelectorAll<HTMLElement>("#quiet-vault-button")) {
      if (old === host) continue;
      // A pre-0.1.1 observer has no teardown hook and recreates a removed host.
      // Keep it connected but inert/hidden so that observer cannot resurrect a
      // stale button. Newer contexts dispose themselves after invalidation.
      old.id = "hush-retired-button";
      old.hidden = true; old.inert = true;
      old.style.setProperty("display", "none", "important");
      old.setAttribute("aria-hidden", "true");
    }
  }
  function refresh(): void {
    timer = null;
    if (invalidated) return;
    // Extension reload creates a fresh isolated world; the previous world's
    // DOM observers can survive even though its extension API is invalid.
    try { if (!chrome.runtime.id) { dispose(); return; } }
    catch { dispose(); return; }
    retirePreviousButtons();
    if (previousUrl !== location.href) { previousUrl = location.href; dismissedUrl = null; }
    if (!providerForUrl(location.href) || dismissedUrl === location.href || detectMode(document, location.href) !== "temporary") {
      removeButton(); return;
    }
    if (host?.isConnected) return;
    host = document.createElement("div");
    host.id = "quiet-vault-button";
    // Keep our closed shadow tree out of the provider's CSS and selectors.
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; position: fixed; right: 12px; bottom: 110px; z-index: 2147483000; pointer-events: none; }
      .rail { display: flex; align-items: center; justify-content: flex-end; gap: 3px; }
      [hidden] { display: none !important; }
      .help { box-sizing: border-box; width: min(330px, calc(100vw - 32px)); margin-bottom: 10px; padding: 14px; border: 1px solid #75988a; border-radius: 12px; background: #f0f3ed; color: #183e36; pointer-events: auto; box-shadow: 0 3px 16px #0002; font: 12px/1.5 system-ui,sans-serif; }
      .help strong { display: block; margin-bottom: 6px; font-weight: 650; }
      .help p { margin: 0 0 10px; overflow-wrap: anywhere; }
      .help .actions { display: flex; flex-wrap: wrap; gap: 8px; }
      .help button { padding: 7px 9px; border: 1px solid #75988a; border-radius: 7px; background: #fff; color: #183e36; }
      button:disabled { opacity: .6; cursor: wait; }
      button { all: unset; box-sizing: border-box; cursor: pointer; pointer-events: auto; font: 12px/1.3 system-ui,sans-serif; }
      .save { width: 36px; height: 36px; display: grid; place-items: center; border-radius: 12px; background: #183e36; color: #e3f5e7; border: 1px solid #75988a; box-shadow: 0 2px 8px #0002; }
      .save:hover { background: #286050; }
      .close { width: 18px; height: 24px; color: #64776f; text-align: center; background: #f0f3ed; border-radius: 8px; }
      button:focus-visible { outline: 3px solid #76a7ff; outline-offset: 3px; }
      svg { width: 18px; height: 18px; }
      @media(max-width:600px) { :host { right: 7px; bottom: 145px; } }
    `;
    const rail = document.createElement("div"); rail.className = "rail";
    const help = document.createElement("div"); help.className = "help"; help.hidden = true;
    help.setAttribute("role", "status"); help.setAttribute("aria-live", "polite");
    const heading = document.createElement("strong"); heading.textContent = "Opening Hush…";
    const status = document.createElement("p"); status.setAttribute("data-hush-control", "launch-status");
    const actions = document.createElement("div"); actions.className = "actions"; actions.hidden = true;
    const retry = document.createElement("button"); retry.type = "button"; retry.textContent = "Try popup again"; retry.setAttribute("data-hush-control", "retry-popup");
    const archive = document.createElement("button"); archive.type = "button"; archive.textContent = "Open archive tab"; archive.setAttribute("data-hush-control", "open-archive");
    actions.append(retry, archive); help.append(heading, status, actions);
    const save = document.createElement("button"); save.className = "save"; save.setAttribute("data-hush-control", "open-popup");
    save.type = "button"; save.title = "Save temporary chat to Hush";
    save.setAttribute("aria-label", "Save temporary chat locally with Hush");
    // No innerHTML: also works on pages enforcing Trusted Types.
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [name, value] of Object.entries({ viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "aria-hidden": "true" })) svg.setAttribute(name, value);
    const outline = document.createElementNS(svg.namespaceURI, "path");
    outline.setAttribute("d", "M8 10V7a4 4 0 0 1 8 0v3M12 14v3M8 10h8a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3v-5a3 3 0 0 1 3-3Z");
    svg.append(outline); save.append(svg);
    let opening = false;
    async function open(type: "OPEN_VAULT" | "OPEN_ARCHIVE"): Promise<void> {
      if (opening || invalidated) return;
      // Recheck mode at the click boundary; a stale button must not capture.
      if (detectMode(document, location.href) !== "temporary") { refresh(); return; }
      opening = true; save.disabled = true; retry.disabled = true; archive.disabled = true;
      help.hidden = false; actions.hidden = true;
      heading.textContent = type === "OPEN_VAULT" ? "Opening Hush…" : "Opening the archive tab…";
      status.textContent = "Your chat will not be refreshed or saved.";
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const response = await Promise.race([
          chrome.runtime.sendMessage({ type }),
          new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error("Hush did not respond. Reload the Hush extension—not this chat—and try again.")), 12_000); }),
        ]);
        if (!response?.ok) throw new Error(response?.error || "Could not open Hush.");
        help.hidden = true;
      } catch (error) {
        heading.textContent = "Hush couldn’t open";
        const detail = error instanceof Error ? error.message : "The browser did not open Hush.";
        status.textContent = /context invalidated|receiving end|could not establish connection/i.test(detail)
          ? "Hush lost its connection. Reload the Hush extension—not this chat—and try again."
          : detail.slice(0, 700);
        actions.hidden = false;
      } finally {
        clearTimeout(deadline); opening = false;
        save.disabled = false; retry.disabled = false; archive.disabled = false;
      }
    }
    save.addEventListener("click", () => { void open("OPEN_VAULT"); });
    retry.addEventListener("click", () => { void open("OPEN_VAULT"); });
    archive.addEventListener("click", () => { void open("OPEN_ARCHIVE"); });
    const close = document.createElement("button"); close.type = "button"; close.className = "close";
    close.textContent = "×"; close.title = "Hide Hush for this conversation"; close.setAttribute("aria-label", close.title);
    close.addEventListener("click", () => { dismissedUrl = location.href; removeButton(); });
    rail.append(save, close); shadow.append(style, help, rail); document.documentElement.append(host);
  }
  function schedule(): void {
    if (timer === null && !invalidated) timer = setTimeout(refresh, 180);
  }
  const observer = new MutationObserver(schedule);
  observer.observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["role", "aria-level", "aria-pressed", "aria-checked", "aria-selected", "aria-label", "aria-hidden", "data-state", "data-testid", "data-turn", "data-message-author-role", "hidden", "title", "class", "style"],
  });
  window.addEventListener("popstate", schedule);
  window.addEventListener("hashchange", schedule);
  const onMessage = (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (value: unknown) => void): void => {
    if (invalidated || sender.id !== chrome.runtime.id || !message || typeof message !== "object") return;
    const type = (message as { type?: unknown }).type;
    try {
      if (type === "PING_HUSH") { schedule(); sendResponse({ ok: true }); }
      if (type === "INSPECT_CHAT") sendResponse({ ok: true, value: { provider: providerForUrl(location.href), mode: detectMode(document, location.href) } });
      if (type === "CAPTURE_CHAT") sendResponse({ ok: true, value: captureConversation(document, location.href) });
      if (type === "REFRESH_MODE") schedule();
    } catch (error) { sendResponse({ ok: false, error: error instanceof Error ? error.message : "Could not read this chat." }); }
  };
  chrome.runtime.onMessage.addListener(onMessage);
  let capture: { controller: AbortController; port: chrome.runtime.Port } | null = null;
  const onConnect = (port: chrome.runtime.Port): void => {
    if (port.name !== "HUSH_CAPTURE") return;
    if (invalidated || port.sender?.id !== chrome.runtime.id) { port.disconnect(); return; }
    let started = false;
    port.onMessage.addListener(message => {
      if (message?.type !== "START" || started) return;
      started = true;
      if (capture) { port.postMessage({ type: "ERROR", error: "Another capture is already reading this chat. Cancel it or wait for it to finish." }); port.disconnect(); return; }
      const job = { controller: new AbortController(), port }; capture = job;
      let connected = true;
      const sourceUrl = location.href, sourceMode = detectMode(document, sourceUrl);
      port.onDisconnect.addListener(() => { connected = false; job.controller.abort(); });
      void collectConversation(document, job.controller.signal, value => {
        if (connected) port.postMessage({ type: "PROGRESS", value });
      }).then(async value => {
        let interrupted = false;
        const interrupt = (event: Event) => { if (event.isTrusted) interrupted = true; };
        const events = ["wheel", "touchstart", "pointerdown", "keydown"];
        for (const type of events) document.addEventListener(type, interrupt, { capture: true, passive: true });
        try {
          await sendJson(port, value, MAX_CAPTURE_TRANSFER_BYTES, () => {
            if (interrupted) throw new Error("Capture stopped because the chat was used. Nothing was saved; try again without scrolling or typing during capture.");
            if (location.href !== sourceUrl) throw new Error("The conversation changed during capture. No snapshot was saved.");
            if (detectMode(document, location.href) !== sourceMode) throw new Error("The chat mode changed during capture. No snapshot was saved.");
            return connected && !invalidated && !job.controller.signal.aborted;
          }, job.controller.signal);
        } finally { for (const type of events) document.removeEventListener(type, interrupt, true); }
      }).catch(error => {
        if (connected) {
          try { port.postMessage({ type: "ERROR", error: error instanceof Error ? error.message : "Capture failed. Nothing was saved.", diagnostic: error instanceof CaptureLayoutError ? error.diagnostic ?? null : null }); }
          catch { /* The receiver may have closed before its disconnect event. */ }
        }
      }).finally(() => { if (capture === job) capture = null; port.disconnect(); });
    });
  };
  chrome.runtime.onConnect.addListener(onConnect);
  function dispose(): string | null {
    invalidated = true;
    capture?.controller.abort(); capture?.port.disconnect();
    if (timer !== null) clearTimeout(timer);
    observer.disconnect(); removeButton();
    window.removeEventListener("popstate", schedule);
    window.removeEventListener("hashchange", schedule);
    try { chrome.runtime.onMessage.removeListener(onMessage); chrome.runtime.onConnect.removeListener(onConnect); } catch { /* Previous extension context invalidated. */ }
    delete scope.__hushContent;
    return dismissedUrl;
  }
  refresh();
  return { dispose };
}
