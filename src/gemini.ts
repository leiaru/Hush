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
export interface GeminiEntry { node: Element; content: Element; message: Message; images: HTMLImageElement[] }
export function geminiEntries(document: Document, visible: Visible, format = formattedMessage): GeminiEntry[] {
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
    const images: HTMLImageElement[] = [];
    const regions: Element[] = [];
    if (role === "user") {
      const users = Array.from(node.querySelectorAll("user-query-content")).filter(element => visible(element, true));
      if (users.length !== 1) fail(node, new Set(), true);
      const user = users[0]!;
      regions.push(...Array.from(user.querySelectorAll(".file-preview-container")).filter(element => !element.closest("user-query-file-preview") && visible(element, true)));
      const cards = Array.from(user.querySelectorAll("user-query-file-preview")).filter(element => visible(element, true));
      for (const card of cards) {
        if (!regions.some(region => region.contains(card)) || card.querySelector("user-query-file-preview")) fail(card, new Set(), true);
        const matches = Array.from(card.querySelectorAll<HTMLImageElement>(".file-preview-container > button.preview-image-button > img.preview-image")).filter(image => visible(image, true));
        if (matches.length !== 1) throw new Error("A Gemini attachment is not a supported image preview. No snapshot was saved; Hush will not omit the attachment.");
        images.push(matches[0]!);
        fail(card, new Set(matches));
      }
      for (const region of regions) {
        if (!cards.some(card => region.contains(card)) && Array.from(region.children).some(child => visible(child, true))) fail(region, new Set(), true);
        fail(region, new Set(cards));
        for (const child of region.querySelectorAll("*")) {
          if (cards.some(card => card.contains(child)) || child.closest("button, [role=button]") || !visible(child, true)) continue;
          if (!child.matches("div, span, user-query-file-carousel")) fail(child, new Set(), true);
        }
      }
      // Every loaded image in the user boundary must belong to an explicit card.
      // UI omission rules (notably buttons) cannot make attachments disappear.
      for (const media of user.querySelectorAll("img, video, audio, canvas, object, embed, iframe")) {
        if (visible(media, true) && !images.includes(media as HTMLImageElement)) fail(media, new Set(), true);
      }
    }
    const candidates = Array.from(node.querySelectorAll(role === "user" ? "user-query-content .query-text" : "model-response-content")).filter(element => visible(element, true));
    if (candidates.length !== 1 && !(role === "user" && candidates.length === 0 && images.length)) fail(node, new Set(), true);
    const content = candidates[0] ?? node;
    fail(node, new Set([...candidates, ...regions]));
    if (role === "assistant") {
      const blocks = Array.from(content.querySelectorAll("message-content .markdown")).filter(element => visible(element, true));
      if (!blocks.length) fail(content, new Set(), true);
      fail(content, new Set(blocks));
      if (Array.from(content.querySelectorAll("img, video, audio, canvas, object, embed, iframe")).some(media => visible(media, true))) {
        throw new Error("This Gemini reply contains unsupported media. No snapshot was saved; Hush will not omit it.");
      }
    }
    const message: Message = candidates.length ? format(content, role, options) : { role, content: "", format: "plain" };
    if (!message.content.trim() && !images.length) throw new CaptureLayoutError("A loaded Gemini message has no supported text. No snapshot was saved; Hush will not omit that message.");
    return { node, content, message, images };
  });
}
