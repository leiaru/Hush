import { captureFrame, captureGemini, detectMode } from "./adapters";
import { CaptureLayoutError } from "./capture-error";
import { describeLayout, diagnosticCount } from "./capture-diagnostic";
import type { CaptureDiagnostic } from "./capture-diagnostic";
import { CaptureOrder } from "./capture-order";
import type { CaptureEntry } from "./capture-order";
import { createMessageFormatter, formattedMessage, unclaimedTextNodes } from "./formatting";
import { providerForUrl } from "./sites";
import { validateConversation } from "./schema";
import type { Snapshot } from "./schema";

export interface CaptureProgress { phase: "starting" | "earlier" | "verifying"; count: number }
export interface CaptureResult { snapshot: Snapshot; coverage: "scanned" | "loaded" }
const cancelled = () => new Error("Capture cancelled. Nothing was saved.");
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(cancelled()); return; }
    const abort = () => { clearTimeout(timer); reject(cancelled()); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function identityReader(): (node: Element, role: string) => string {
  const dom = new WeakMap<Element, string>(); let next = 0;
  return (node, role) => {
    // IDs remain opaque; never identify messages by their text or parse sequence numbers.
    const selection = node.closest("[data-chatgpt-selection-message-id]") ?? node.querySelector("[data-chatgpt-selection-message-id]");
    const search = node.closest("[data-chatgpt-search-unit-key]") ?? node.querySelector("[data-chatgpt-search-unit-key]");
    const marker = selection?.getAttribute("data-chatgpt-selection-message-id") || search?.getAttribute("data-chatgpt-search-unit-key") || node.getAttribute("data-testid");
    if (marker) {
      if (marker.length > 1024) throw new Error("Unsupported message identity. No snapshot was saved.");
      return JSON.stringify([role, selection ? "selection" : search ? "search" : "turn", marker]);
    }
    let id = dom.get(node); if (!id) { id = `dom:${++next}`; dom.set(node, id); }
    return id;
  };
}

function scrollContainer(document: Document, nodes: Element[]): HTMLElement {
  for (let node: Element | null = nodes[0]!.parentElement; node; node = node.parentElement) {
    const style = document.defaultView!.getComputedStyle(node);
    if (node.clientHeight > 0 && node.scrollHeight > node.clientHeight + 2 && /^(auto|scroll)$/.test(style.overflowY) && nodes.every(entry => node!.contains(entry))) return node as HTMLElement;
  }
  const root = document.scrollingElement;
  if (!(root instanceof HTMLElement)) throw new Error("Hush could not locate the conversation's scrolling area. No snapshot was saved.");
  for (const entry of nodes) for (let node = entry.parentElement; node && node !== root; node = node.parentElement) {
    if (node.scrollHeight > node.clientHeight + 2 && /^(auto|scroll)$/.test(document.defaultView!.getComputedStyle(node).overflowY)) throw new Error("Multiple conversation scrolling areas were found. No snapshot was saved.");
  }
  return root;
}

type Direction = -1 | 1;
export async function collectConversation(document: Document, signal: AbortSignal, progress: (value: CaptureProgress) => void): Promise<CaptureResult> {
  const url = document.location.href;
  const started = performance.now();
  let scroller: HTMLElement | null = null;
  let original: { top: number; left: number; bottom: boolean } | null = null;
  const mode = detectMode(document, url);
  let format: typeof formattedMessage | undefined = createMessageFormatter();
  const identity = identityReader();
  const order = new CaptureOrder();
  const verified = new Set<string>();
  let phase: CaptureProgress["phase"] = "starting";
  let interrupted = false;
  let revision = 0;
  const observer = new MutationObserver(() => { revision++; });
  observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  const interrupt = (event: Event) => { if (event.isTrusted) interrupted = true; };
  for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) document.addEventListener(type, interrupt, { capture: true, passive: true });
  function check(): void {
    if (signal.aborted) throw cancelled();
    if (interrupted) throw new Error("Capture stopped because the chat was used. Nothing was saved; try again without scrolling or typing during capture.");
    if (document.location.href !== url || (scroller && !scroller.isConnected)) throw new Error("The conversation changed during capture. No snapshot was saved.");
    if (performance.now() - started > 180_000) throw new Error("The chat took too long to collect safely. No snapshot was saved; try again when it has finished loading.");
  }
  function read(fresh = false) {
    check();
    const frame = captureFrame(document, url, fresh ? formattedMessage : format!);
    if (frame.snapshot.mode !== mode) throw new Error("The chat mode changed during capture. No snapshot was saved.");
    const entries: CaptureEntry[] = frame.entries.map(({ node, message }) => {
      if (scroller && !scroller.contains(node)) throw new Error("The conversation's scrolling area changed. No snapshot was saved.");
      if (!message.content.trim()) throw new CaptureLayoutError("A loaded message has no supported text. No snapshot was saved; Hush will not omit that message.");
      return { id: identity(node, message.role), message };
    });
    return { snapshot: frame.snapshot, entries, roots: frame.entries };
  }
  type Frame = ReturnType<typeof read>;
  const position = () => JSON.stringify([scroller?.scrollTop ?? 0, scroller?.scrollHeight ?? 0, scroller?.clientHeight ?? 0]);
  const fingerprint = (frame: Frame) => JSON.stringify([position(), frame.entries]);
  function endpoint(direction?: Direction): boolean {
    if (!scroller || !direction) return false;
    return direction < 0 ? scroller.scrollTop <= 2 : scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 2;
  }
  function covered(frame: Frame, direction?: Direction): boolean {
    if (!scroller || !direction) return true;
    // Only use previously supported turn boundaries. A virtualizer's blank
    // spacer cannot qualify for the short, already-covered-content wait.
    let top = Infinity; let bottom = -Infinity;
    for (const { node } of frame.roots) {
      const root = node.closest('[data-talvt-turn-state]') ?? node.closest('article[data-testid^="conversation-turn-"], [data-turn="user"], [data-turn="assistant"]') ?? node;
      let rect = root.getBoundingClientRect();
      if (!rect.height) { const range = document.createRange(); range.selectNodeContents(root); rect = range.getBoundingClientRect(); }
      if (rect.height) { top = Math.min(top, rect.top); bottom = Math.max(bottom, rect.bottom); }
    }
    const viewportTop = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
    const edge = direction < 0 ? viewportTop : viewportTop + scroller.clientHeight;
    return edge >= top - 2 && edge <= bottom + 2;
  }
  function rememberLayout(error: CaptureLayoutError): void {
    try {
      if (error.diagnosticScope && !error.initialLayout) error.initialLayout = describeLayout(error.diagnosticScope, error.witnesses.map(witness => witness.node));
    } catch { /* Diagnostics must never change capture's success/failure policy. */ }
  }
  function layoutFailure(error: CaptureLayoutError, reason: CaptureDiagnostic["reason"], recoveryMs = 0, reads = 1,
    witnesses = new Map(error.witnesses.map(({ node, text }) => [node, text])), captured?: Set<Text>): CaptureLayoutError {
    // A failed best-effort sample must not be retried as a different failure kind.
    error.diagnosticAttempted = true;
    try {
      // A recovery problem was already sampled at first observation. If that
      // failed, don't present a later sample as its initial state.
      if (reason === "direct") rememberLayout(error);
      if (error.diagnosticScope && error.initialLayout) {
        const nodes = [...witnesses.keys()];
        error.diagnostic = {
          format: "hush-capture-layout", version: 1, provider: "chatgpt", phase, reason,
          elapsedMs: diagnosticCount(performance.now() - started), recoveryMs: diagnosticCount(recoveryMs), reads: diagnosticCount(reads),
          witnesses: { total: diagnosticCount(nodes.length), disconnected: diagnosticCount(nodes.filter(node => !node.isConnected).length),
            changed: diagnosticCount(nodes.filter(node => node.data !== witnesses.get(node)).length),
            notCaptured: captured ? diagnosticCount(nodes.filter(node => !captured.has(node)).length) : null },
          initial: error.initialLayout, final: describeLayout(error.diagnosticScope, nodes),
        };
      }
    } catch { /* No diagnostic is preferable to affecting capture or leaking raw errors. */ }
    return error;
  }
  async function settle(direction?: Direction, returning = false): Promise<Frame> {
    const began = performance.now();
    const deadline = began + 8000;
    let lastRevision = -1; let lastPosition = ""; let lastRead = -Infinity;
    let previous = ""; let quietSince = performance.now();
    let frame: Frame | undefined;
    let problem: CaptureLayoutError | undefined; let problemSince = 0; let reads = 0;
    const unresolved = new Map<Text, string>();
    const quietWindow = (value?: Frame) => endpoint(direction) || (value && direction && !covered(value, direction)) ? 900 : direction ? 80 : 120;
    for (;;) {
      check();
      // If an unknown reply vanishes/changes, don't turn a failed frame into a
      // successful user-only snapshot. A remount we cannot prove is safe fails.
      if (problem && [...unresolved].some(([node, text]) => !node.isConnected || node.data !== text)) throw layoutFailure(problem, "witness-lost-or-changed", performance.now() - problemSince, reads, unresolved);
      const now = performance.now();
      const quiet = quietWindow(frame);
      if (!frame || lastRevision !== revision || lastPosition !== position() || now - lastRead >= 128 || now - quietSince >= quiet) {
        let next: Frame | undefined;
        try { reads++; next = read(); }
        catch (error) {
          if (!(error instanceof CaptureLayoutError)) throw error;
          if (!problem || (!problem.witnesses.length && error.witnesses.length)) { problem = error; problemSince = now; rememberLayout(error); }
          for (const { node, text } of error.witnesses) if (!unresolved.has(node)) unresolved.set(node, text);
          if (now - problemSince >= problem.retryMs) throw layoutFailure(problem, "retry-limit", now - problemSince, reads, unresolved);
          frame = undefined; previous = ""; quietSince = performance.now();
        }
        if (next) {
          if (problem) {
            const captured = new Set(next.roots.flatMap(root => unclaimedTextNodes(root.content, new Set())));
            if ([...unresolved.keys()].some(node => !captured.has(node))) throw layoutFailure(problem, "witness-not-captured", performance.now() - problemSince, reads, unresolved, captured);
          }
          const value = fingerprint(next);
          if (value !== previous) { previous = value; quietSince = performance.now(); }
          frame = next;
        }
        lastRevision = revision; lastPosition = position(); lastRead = performance.now();
      }
      // Uncovered regions (including legitimate padding) retain the conservative
      // endpoint-size wait, rather than being mistaken for a fast mounted frame.
      if (frame && performance.now() - quietSince >= quietWindow(frame)) {
        if (!returning || order.overlaps(frame.entries)) return frame;
        // A slow virtualizer may still show the overshot window after we move
        // back. Wait for the previously accepted identities, without weakening
        // the continuity check or accepting this unrelated frame.
        if (performance.now() - began >= 1500) order.assertOverlap(frame.entries);
      }
      if (performance.now() >= deadline) throw new Error("The chat did not settle while loading. No snapshot was saved; wait for it to finish and try again.");
      await delay(32, signal);
    }
  }
  function accept(frame: Frame, verifying = false): void {
    if (verifying) {
      // An independent fresh extraction, not a cache hit, remains authoritative
      // on every accepted verification window.
      const fresh = read(true);
      if (fingerprint(fresh) !== fingerprint(frame)) throw new Error("A message changed during capture. Wait for the chat to finish, then try again. No snapshot was saved.");
      frame = fresh;
    }
    order.add(frame.entries);
    if (verifying) for (const entry of frame.entries) verified.add(entry.id);
    progress({ phase, count: order.size });
  }
  async function advance(direction: Direction, verifying: boolean): Promise<Frame> {
    const start = scroller!.scrollTop;
    let step = Math.max(1, scroller!.clientHeight * 0.85);
    for (let attempt = 0; ; attempt++) {
      check();
      const end = scroller!.scrollHeight - scroller!.clientHeight;
      scroller!.scrollTo({ top: Math.max(0, Math.min(end, start + direction * step)), behavior: "instant" });
      const frame = await settle(direction);
      if (order.overlaps(frame.entries) || attempt === 3 || step <= 2) { accept(frame, verifying); return frame; }
      // Don't mutate the order graph with a nonoverlapping frame. Return to the
      // accepted window, revalidate it, then try a smaller step. Permanent gaps fail.
      scroller!.scrollTo({ top: start, behavior: "instant" });
      accept(await settle(undefined, true), verifying);
      if (Math.abs(scroller!.scrollTop - start) > 2) throw new Error("The conversation's scroll position changed during capture. No snapshot was saved.");
      step /= 2;
    }
  }
  try {
    check();
    // Claude and Gemini stay loaded-only; ChatGPT traversal/recovery is not assumed portable.
    if (providerForUrl(url) === "gemini") return { snapshot: await captureGemini(document, url, signal, check), coverage: "loaded" };
    if (providerForUrl(url) !== "chatgpt") return { snapshot: read().snapshot, coverage: "loaded" };
    const initial = await settle();
    scroller = scrollContainer(document, initial.roots.map(entry => entry.node));
    original = { top: scroller.scrollTop, left: scroller.scrollLeft, bottom: Math.abs(scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) <= 2 };
    accept(initial);
    if (scroller.scrollHeight <= scroller.clientHeight + 2) {
      const frame = read(); accept(frame, true);
      return { snapshot: { ...frame.snapshot, messages: order.finish(verified) }, coverage: "scanned" };
    }
    phase = "earlier";
    // When already at the top, still allow delayed prepended history to mount.
    // A traversal that just reached the top has already done this endpoint wait.
    if (endpoint(-1)) accept(await settle(-1));
    while (!endpoint(-1)) {
      const before = scroller.scrollTop; const countBefore = order.size;
      await advance(-1, false);
      if (scroller.scrollTop >= before - 1 && order.size === countBefore && !endpoint(-1)) throw new Error("Hush could not reach the beginning of the chat. No snapshot was saved.");
    }
    phase = "verifying";
    accept(read(), true);
    let last = initial.snapshot;
    do {
      const before = scroller.scrollTop; const countBefore = order.size;
      const frame = await advance(1, true); last = frame.snapshot;
      if (scroller.scrollTop <= before + 1 && order.size === countBefore && !endpoint(1)) throw new Error("Hush could not reach the end of the chat. No snapshot was saved.");
    } while (!endpoint(1));
    const messages = order.finish(verified);
    const body = validateConversation({ version: last.version, sourceUrl: last.sourceUrl, messages });
    return { snapshot: { ...last, ...body }, coverage: "scanned" };
  } catch (error) {
    if (error instanceof CaptureLayoutError && !error.diagnosticAttempted) layoutFailure(error, "direct");
    throw error;
  } finally {
    observer.disconnect(); format = undefined;
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) document.removeEventListener(type, interrupt, true);
    if (document.location.href === url && scroller?.isConnected && original) scroller.scrollTo({ top: original.bottom ? scroller.scrollHeight : original.top, left: original.left, behavior: "instant" });
  }
}
