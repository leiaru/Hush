import { providerForUrl, providerName } from "./sites";
import type { ChatMode, Provider } from "./sites";
import { MAX_TITLE, validateConversation } from "./schema";
import type { Message, Snapshot } from "./schema";
import { formattedMessage, unclaimedTextNodes } from "./formatting";
import { CaptureLayoutError } from "./capture-error";
import { geminiMode, geminiStreaming, geminiEntries } from "./gemini";
import { copyImage } from "./capture-image";
import { imageByteLength, MAX_IMAGES, MAX_IMAGE_TOTAL_BYTES, MAX_IMAGE_TOTAL_PIXELS } from "./image";
import type { ImageAttachment } from "./image";

const GPT_ROLE_MESSAGES = '[data-message-author-role="user"], [data-message-author-role="assistant"]';
const GPT_TURNS = 'article[data-testid^="conversation-turn-"], [data-turn="user"], [data-turn="assistant"]';
// User bubbles and DIL replies have distinct, explicitly supported DOM shapes.
const GPT_USER_BUBBLE = '[data-user-message-bubble]';
const GPT_LIVE_TURN = '[data-talvt-turn-state]';
const GPT_SELECTION_MESSAGE = '[data-chatgpt-selection-conversation-id][data-chatgpt-selection-message-id]';
// DIL assistant replies use this renderer instead of .markdown/prose
// or data-message-author-role. Require the whole observed structural signature,
// not an isolated DIL attribute, generated class suffix, or guessed attribute value.
const GPT_DIL_REPLY = `${GPT_SELECTION_MESSAGE}:has([data-markdown-text-style] [data-dil-source-message-id] [data-dil-message-id])`;
const GPT_KNOWN_CONTENT = `${GPT_ROLE_MESSAGES}, ${GPT_USER_BUBBLE}, ${GPT_DIL_REPLY}`;
// An unrecognized selection-message wrapper is still a boundary: it must fail
// speaker identification rather than disappear when no live-turn wrapper exists.
const GPT_MESSAGES = `${GPT_KNOWN_CONTENT}, ${GPT_SELECTION_MESSAGE}, ${GPT_TURNS}, ${GPT_LIVE_TURN}`;
const CLAUDE_MESSAGES = '[data-testid="user-message"], [data-testid="user-message-content"], [data-testid="assistant-message"], .font-claude-response';
const EXCLUDED_MODE_CONTEXT = `${GPT_MESSAGES}, ${CLAUDE_MESSAGES}, article, [data-testid^="conversation-turn-"], .markdown, .prose, .whitespace-pre-wrap, [contenteditable], textarea, [role="menu"], [role="dialog"], aside`;
const EXCLUDED_CAPTURE_CONTEXT = 'header, nav, aside, [role="banner"], [role="navigation"], [role="menu"], [role="dialog"], [contenteditable], textarea';
const PAGE_HEADER = 'header, [role="banner"], #page-header';
const TEMPORARY_BANNER = '[data-testid="temporary-chat-header"], [data-testid="temporary-chat-banner"]';
function modeEvidence(element: Element): boolean {
  if (element.closest(EXCLUDED_MODE_CONTEXT) || !visible(element)) return false;
  // ChatGPT may put its top controls in a navigation landmark. Side navigation
  // still isn't evidence of the current conversation's mode.
  return !element.closest('nav, [role="navigation"]') || !!element.closest(PAGE_HEADER);
}

function visible(element: Element, allowContents = false): boolean {
  if (element.closest('[hidden], [aria-hidden="true"]')) return false;
  for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
    const style = element.ownerDocument.defaultView?.getComputedStyle(ancestor);
    if (style?.display === "none" || style?.visibility === "hidden" || style?.visibility === "collapse" || style?.opacity === "0") return false;
  }
  if (element.getClientRects().length) return true;
  // display:contents intentionally has no layout box. Its rendered children
  // are still a message; hidden ancestors must continue to exclude them.
  if (!allowContents || element.ownerDocument.defaultView?.getComputedStyle(element).display !== "contents") return false;
  return Array.from(element.childNodes).some(child => {
    if (child instanceof Element) return visible(child, true);
    if (child.nodeType !== Node.TEXT_NODE || !child.textContent?.trim()) return false;
    const range = element.ownerDocument.createRange(); range.selectNodeContents(child);
    return range.getClientRects().length > 0;
  });
}
function controlLabel(element: Element): string {
  return (element.getAttribute("aria-label") || element.getAttribute("title") || element.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
}
function activeTemporaryHeading(document: Document): boolean {
  const interactive = 'button, a, [role="button"], [role="switch"], [role="link"]';
  const isHeading = (element: Element): boolean =>
    modeEvidence(element) && !element.closest(interactive) && !element.querySelector(interactive) &&
    /^temporary(?: chat)?(?: mode)?$/.test(controlLabel(element));
  // The active heading may be in main, not a <header>, and remains authoritative
  // after sending or opening an existing chat. Neither URL flags nor the number
  // of messages participate in this decision.
  if (Array.from(document.querySelectorAll(`h1, h2, h3, h4, h5, h6, [role="heading"], ${TEMPORARY_BANNER}`)).some(isHeading)) return true;
  // App chrome also uses plain div/span labels rather than semantic headings.
  for (const header of document.querySelectorAll(PAGE_HEADER)) {
    if ([header, ...header.querySelectorAll("div, span, p")].some(isHeading)) return true;
  }
  return false;
}

export function detectMode(document: Document, url: string): ChatMode {
  // URL check precedes ANY DOM query, even when invoked directly in tests.
  const provider = providerForUrl(url);
  if (!provider) return "unknown";
  if (provider === "gemini") return geminiMode(document, visible);
  if (provider === "chatgpt") {
    // ChatGPT's explicit URL mode survives page re-renders. Do not require a
    // heading/control as corroboration: after sending, that UI may disappear.
    // Exact-origin validation above still happens before any mode detection.
    const flags = new URL(url).searchParams.getAll("temporary-chat");
    if (flags.length === 1 && flags[0] === "true") return "temporary";
    // Retain positive UI evidence for layouts/routes without the URL flag.
    if (activeTemporaryHeading(document)) return "temporary";
  }
  const mode = provider === "chatgpt" ? "temporary" : "incognito";
  const label = new RegExp(`^${mode}(?: chat)?(?: mode)?$`);
  const exitLabel = new RegExp(`^(?:exit|leave|disable|turn off|end) ${mode}(?: chat)?(?: mode)?$`);
  const onLabel = new RegExp(`^${mode}(?: chat)?(?: mode)? (?:is on|enabled|\\(on\\))$`);
  let regular = false;
  for (const control of document.querySelectorAll('button, [role="button"], [role="switch"]')) {
    if (!modeEvidence(control)) continue;
    // An accessible name can name the toggle while its title describes the
    // current action (e.g. "Turn off temporary chat"). Check both, not just one.
    const labels = [control.getAttribute("aria-label"), control.getAttribute("title"), control.textContent]
      .filter((text): text is string => !!text).map(text => text.replace(/\s+/g, " ").trim().toLowerCase());
    const named = labels.some(text => label.test(text) || exitLabel.test(text) || onLabel.test(text));
    if (!named) continue; // "Use incognito" / "Start temporary chat" are entry points.
    const state = control.getAttribute("aria-pressed") ?? control.getAttribute("aria-checked") ?? control.getAttribute("aria-selected") ?? control.getAttribute("data-state");
    if (state === "false" || state === "off" || state === "unchecked") { regular = true; continue; }
    if (labels.some(text => exitLabel.test(text) || onLabel.test(text))) return "temporary";
    if (state === "true" || state === "on" || state === "checked") return "temporary";
  }
  return regular ? "regular" : "unknown";
}

function messageNodes(document: Document, provider: Provider): Element[] {
  const selector = provider === "chatgpt" ? GPT_MESSAGES : CLAUDE_MESSAGES;
  const candidates = Array.from(document.querySelectorAll(selector)).filter(node =>
    !node.closest(EXCLUDED_CAPTURE_CONTEXT) && !node.parentElement?.closest(selector) && visible(node, true),
  );
  return candidates.flatMap(node => {
    if (provider !== "chatgpt" || !node.matches(GPT_LIVE_TURN) || node.matches(GPT_KNOWN_CONTENT)) return [node];
    // A live turn container isn't assumed to be one author. Extract positively
    // identified content roots in DOM order, then reject any unclaimed prose.
    // In particular, never save only the user half of an unsupported reply.
    const roots = Array.from(node.querySelectorAll(GPT_KNOWN_CONTENT)).filter(root =>
      !root.parentElement?.closest(GPT_KNOWN_CONTENT) && !root.closest(EXCLUDED_CAPTURE_CONTEXT) && visible(root, true),
    );
    const unclaimed = unclaimedTextNodes(node, new Set(roots));
    if (unclaimed.length) throw new CaptureLayoutError("Hush found a ChatGPT turn with an unsupported speaker or message layout. No snapshot was saved; it will not omit part of the conversation.", unclaimed, 1500, node);
    return roots;
  });
}
function chatgptSpeaker(node: Element): Message["role"] | null {
  if (node.matches(GPT_USER_BUBBLE)) return "user";
  const explicit = node.getAttribute("data-message-author-role") ?? node.getAttribute("data-turn");
  if (explicit === "user" || explicit === "assistant") return explicit;
  const nested = new Set(Array.from(node.querySelectorAll(GPT_ROLE_MESSAGES), element => element.getAttribute("data-message-author-role")));
  if (nested.size === 1) return [...nested][0] as Message["role"];
  if (nested.size > 1) return null;
  if (node.matches(GPT_DIL_REPLY)) {
    // Require the explicit assistant layout, not merely "anything non-user".
    // User bubbles/explicit authors above take precedence over renderer markers.
    return node.querySelector(GPT_USER_BUBBLE) ? null : "assistant";
  }
  // Some turn variants label the speaker with a direct accessibility heading.
  // Never infer alternation or search message prose for "You said".
  for (const heading of Array.from(node.children).filter(child => /^H[1-6]$/.test(child.tagName))) {
    const label = heading.textContent?.replace(/\s+/g, " ").trim() ?? "";
    if (/^you said:?$/i.test(label)) return "user";
    if (/^chatgpt said:?$/i.test(label)) return "assistant";
  }
  return null;
}
function chatgptContent(node: Element, role: Message["role"]): Element {
  const root = node.matches(GPT_KNOWN_CONTENT) ? node : node.querySelector(`[data-message-author-role="${role}"]`) ?? node;
  if (role === "user") {
    const blocks = Array.from(root.querySelectorAll(".whitespace-pre-wrap")).filter(block => visible(block, true));
    if (blocks.length === 1) return blocks[0]!;
  }
  // Keep every semantic content block, not just the first .markdown element.
  return root;
}

// Loaded-only Gemini capture binds text, attachment identity/order and pixels
// across asynchronous encoding. A remount or content mutation is not recovery.
export async function captureGemini(document: Document, url: string, signal: AbortSignal, guard: () => void): Promise<Snapshot> {
  const mode = detectMode(document, url);
  function check() {
    guard();
    if (signal.aborted) throw new Error("Capture cancelled. Nothing was saved.");
    if (document.location.href !== url) throw new Error("The conversation changed during capture. No snapshot was saved.");
    if (detectMode(document, url) !== mode) throw new Error("The chat mode changed during capture. No snapshot was saved.");
    if (geminiStreaming(document, visible)) throw new Error("The response is still streaming. Wait for it to finish, then save again.");
  }
  check();
  const initial = geminiEntries(document, visible);
  const images = initial.flatMap(entry => entry.images);
  if (images.length > MAX_IMAGES) throw new Error(`This snapshot exceeds the ${MAX_IMAGES}-image limit. Nothing was omitted.`);
  if (images.reduce((sum, image) => sum + image.naturalWidth * image.naturalHeight, 0) > MAX_IMAGE_TOTAL_PIXELS) throw new Error(`This snapshot exceeds the ${MAX_IMAGE_TOTAL_PIXELS / (1024 * 1024)}-megapixel total image limit. Nothing was resized or omitted.`);
  if (!images.length) return captureFrame(document, url).snapshot;
  const copies = new Map<HTMLImageElement, ImageAttachment>();
  const signature = JSON.stringify(initial.map(entry => entry.message));
  let changed = false, total = 0;
  const observer = new MutationObserver(() => { changed = true; });
  for (const entry of initial) observer.observe(entry.node, { attributes: true, childList: true, characterData: true, subtree: true });
  function stable() {
    check();
    if (changed || observer.takeRecords().length || initial.some(entry => !entry.node.isConnected)) throw new Error("A message or image changed during capture. No snapshot was saved.");
    const current = geminiEntries(document, visible);
    if (current.length !== initial.length || JSON.stringify(current.map(entry => entry.message)) !== signature ||
      current.some((entry, i) => entry.node !== initial[i]!.node || entry.images.length !== initial[i]!.images.length || entry.images.some((image, j) => image !== initial[i]!.images[j]))) {
      throw new Error("A message or image changed during capture. No snapshot was saved.");
    }
  }
  try {
    for (const image of images) {
      const copy = await copyImage(image, signal, stable);
      total += imageByteLength(copy);
      if (total > MAX_IMAGE_TOTAL_BYTES) throw new Error(`This snapshot exceeds the ${MAX_IMAGE_TOTAL_BYTES / (1024 * 1024)} MiB total image-data limit. Nothing was compressed or omitted.`);
      copies.set(image, copy);
    }
    for (const image of images) {
      const fresh = await copyImage(image, signal, stable);
      if (fresh.data !== copies.get(image)!.data) throw new Error("An image changed during capture. No snapshot was saved.");
    }
    stable();
    return captureFrame(document, url, formattedMessage, copies).snapshot;
  } finally { observer.disconnect(); copies.clear(); }
}

export function captureFrame(document: Document, url: string, format = formattedMessage, copies?: ReadonlyMap<HTMLImageElement, ImageAttachment>): { snapshot: Snapshot; entries: { node: Element; content: Element; message: Message }[] } {
  const provider = providerForUrl(url);
  if (!provider) throw new Error("This is not a supported ChatGPT, Claude or Gemini chat URL.");
  const streaming = provider === "gemini" ? geminiStreaming(document, visible) : Array.from(document.querySelectorAll('[data-is-streaming="true"], button[data-testid="stop-button"]'))
    .some(element => !element.closest(EXCLUDED_CAPTURE_CONTEXT) && visible(element, true)) ||
    Array.from(document.querySelectorAll("button")).some(button =>
      !button.closest(`${EXCLUDED_CAPTURE_CONTEXT}, ${GPT_MESSAGES}, ${CLAUDE_MESSAGES}`) && visible(button) &&
      /^(stop (generating|response|responding)|stop streaming)$/i.test(controlLabel(button)),
    );
  if (streaming) throw new Error("The response is still streaming. Wait for it to finish, then save again.");
  const gemini = provider === "gemini" ? geminiEntries(document, visible, format) : [];
  const hasImages = gemini.some(entry => entry.images.length > 0);
  if (hasImages) for (const entry of gemini) entry.message.attachments = entry.images.map(image => {
    const copy = copies?.get(image);
    if (!copy) throw new Error("Attached images must be copied before preview. No snapshot was saved; Hush will not omit them.");
    return copy;
  });
  const entries: { node: Element; content: Element; message: Message }[] = gemini;
  const messages: Message[] = entries.map(entry => entry.message);
  for (const node of provider === "gemini" ? [] : messageNodes(document, provider)) {
    const role = provider === "chatgpt" ? chatgptSpeaker(node) : /^user-message/.test(node.getAttribute("data-testid") || "") ? "user" : "assistant";
    if (!role) throw new CaptureLayoutError("A conversation turn's speaker could not be identified. No snapshot was saved; Hush will not guess who wrote it.", unclaimedTextNodes(node, new Set()));
    const content = provider === "chatgpt" ? chatgptContent(node, role) : node;
    const message = format(content, role);
    entries.push({ node, content, message });
    if (message.content.trim()) messages.push(message);
  }
  if (!messages.length) throw new CaptureLayoutError("Hush could not identify readable messages in this page layout. No snapshot was saved. The chat may be empty, or its message markup is not supported yet.", [], 8000);
  const source = new URL(url);
  source.search = ""; source.hash = ""; // Tracking/search parameters are unnecessary.
  const body = validateConversation({ version: hasImages ? 3 : 2, sourceUrl: source.href, messages });
  const pageTitle = document.title.replace(/\s*[-|–]\s*(ChatGPT|Claude|(?:Google )?Gemini)\s*$/i, "").trim();
  const suggestedTitle = (!pageTitle || /^(chatgpt|claude|(?:google )?gemini|temporary chat|incognito chat)$/i.test(pageTitle)
    ? `${providerName(provider)} · ${new Date().toLocaleDateString()}` : pageTitle).slice(0, MAX_TITLE);
  return { snapshot: { ...body, provider, mode: detectMode(document, url), suggestedTitle }, entries };
}

export function captureConversation(document: Document, url: string): Snapshot {
  return captureFrame(document, url).snapshot;
}
