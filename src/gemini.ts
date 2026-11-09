import { CaptureLayoutError } from "./capture-error";
import { formattedMessage, unclaimedTextNodes } from "./formatting";
import type { FormattingOptions } from "./formatting";
import type { ChatMode } from "./sites";
import type { Message } from "./schema";

// Inspected in live synthetic Gemini chats. No Angular-generated classes/IDs,
// URL-mode guesses, author alternation, or reuse of another provider's markup.
const HISTORY = 'infinite-scroller[data-test-id="chat-history-container"]';
const SPEAKERS = "user-query, model-response";
const EXCLUDED = 'header, nav, aside, [role="banner"], [role="navigation"], [role="dialog"], [role="menu"], [contenteditable], textarea';
type Visible = (element: Element, allowContents?: boolean) => boolean;
const options: FormattingOptions = {
  omit: element => element.matches(".screen-reader-user-query-label, .screen-reader-model-response-label, code-block .code-block-decoration, model-response-disclaimers"),
  codeLanguage: pre => {
    const label = pre.closest("code-block")?.querySelector(".code-block-decoration > span")?.textContent?.trim().toLowerCase();
    return label && /^[\w+-]{1,32}$/.test(label) ? label : undefined;
  },
  line: element => element.matches("user-query-content .query-text > p.query-text-line"),
};
function histories(document: Document, visible: Visible): Element[] {
  return Array.from(document.querySelectorAll(HISTORY)).filter(node => !node.closest(`${EXCLUDED}, ${SPEAKERS}`) && visible(node, true));
}
export function geminiMode(document: Document, visible: Visible): ChatMode {
  const states = new Set<ChatMode>();
  const roots = histories(document, visible);
  if (roots.length > 1) return "unknown";
  for (const root of roots) {
    const header = root.querySelector(":scope > .temporary-chat-header");
    if (root.classList.contains("temporary-chat") && header && visible(header, true) && /^temporary chat$/i.test(header.textContent?.trim() ?? "")) states.add("temporary");
  }
  for (const control of document.querySelectorAll("temp-chat-button gem-icon-button")) {
    if (control.closest(`${EXCLUDED}, ${SPEAKERS}, ${HISTORY}`)) continue;
    const button = control.querySelector('button[aria-label="Temporary chat"]');
    if (!button || !visible(button)) continue;
    if (control.classList.contains("temp-chat-on") && control.querySelector('mat-icon[fonticon="close"]')) states.add("temporary");
    else if (!control.classList.contains("temp-chat-on") && control.querySelector('mat-icon[fonticon="gemini_chat_temp"]')) states.add("regular");
  }
  // After sending the toggle disappears: absence is NEVER regular-mode evidence.
  return states.size === 1 ? [...states][0]! : "unknown";
}
export function geminiStreaming(document: Document, visible: Visible): boolean {
  return Array.from(document.querySelectorAll('input-container button[aria-label="Stop response"]'))
    .some(node => !node.closest(`${EXCLUDED}, ${SPEAKERS}`) && visible(node)) ||
    histories(document, visible).some(root => Array.from(root.querySelectorAll('model-response [aria-busy="true"]')).some(node => visible(node, true)));
}
export function geminiEntries(document: Document, visible: Visible, format = formattedMessage): { node: Element; content: Element; message: Message }[] {
  const roots = histories(document, visible);
  if (roots.length !== 1) throw new CaptureLayoutError("Hush could not identify one supported Gemini chat history. No snapshot was saved.");
  const root = roots[0]!;
  const fail = (element: Element, boundaries: ReadonlySet<Element>, force = false): void => {
    const text = unclaimedTextNodes(element, boundaries, options);
    if (force || text.length) throw new CaptureLayoutError("Hush found a Gemini turn with an unsupported speaker or message layout. No snapshot was saved; it will not omit part of the conversation.", text);
  };
  const nodes = Array.from(root.querySelectorAll(SPEAKERS)).filter(node => !node.closest(EXCLUDED) && visible(node, true));
  // Text-only checks cannot notice an empty/unsupported non-text reply. Audit
  // the observed direct turn children too; known empty layout placeholders are
  // UI, but an unknown child or a turn with no recognized speaker fails closed.
  for (const child of root.children) {
    if (visible(child, true) && !child.matches(".conversation-container, .temporary-chat-header")) fail(child, new Set(), true);
  }
  for (const turn of root.querySelectorAll(":scope > .conversation-container")) {
    if (!visible(turn, true)) continue;
    if (!nodes.some(node => node.parentElement === turn)) fail(turn, new Set(), true);
    for (const child of turn.children) {
      if (visible(child, true) && !child.matches(`${SPEAKERS}, .restart-chat-button-scroll-placeholder, model-response-disclaimers`)) fail(child, new Set(), true);
    }
  }
  const claimed = new Set(nodes);
  // Only the observed direct history header is UI, not a similarly named node
  // in a message or an arbitrary unrecognized turn wrapper.
  const header = root.querySelector(":scope > .temporary-chat-header");
  if (header) claimed.add(header);
  fail(root, claimed);
  return nodes.map(node => {
    const container = node.closest(".conversation-container");
    if (container?.parentElement !== root || node.parentElement?.closest(SPEAKERS) || node.querySelector(SPEAKERS)) fail(node, new Set(), true);
    const role = node.matches("user-query") ? "user" : "assistant";
    const candidates = Array.from(node.querySelectorAll(role === "user" ? "user-query-content .query-text" : "model-response-content")).filter(element => visible(element, true));
    if (candidates.length !== 1) fail(node, new Set(), true);
    const content = candidates[0]!;
    fail(node, new Set([content]));
    if (role === "assistant") {
      const blocks = Array.from(content.querySelectorAll("message-content .markdown")).filter(element => visible(element, true));
      if (!blocks.length) fail(content, new Set(), true);
      fail(content, new Set(blocks));
    }
    const message = format(content, role, options);
    if (!message.content.trim()) throw new CaptureLayoutError("A loaded Gemini message has no supported text. No snapshot was saved; Hush will not omit that message.");
    return { node, content, message };
  });
}
