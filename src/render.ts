import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import python from "highlight.js/lib/languages/python";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import xml from "highlight.js/lib/languages/xml";
import sql from "highlight.js/lib/languages/sql";
import rust from "highlight.js/lib/languages/rust";
import { safeLink } from "./links";
import { providerName } from "./sites";
import type { Provider } from "./sites";
import type { Conversation, Message } from "./schema";
import { validateConversation } from "./schema";

for (const [name, language] of Object.entries({ javascript, typescript, python, json, bash, css, xml, sql, rust })) hljs.registerLanguage(name, language);
const markdown = new MarkdownIt({
  html: false, linkify: false, typographer: false, maxNesting: 24,
  highlight(code, language) {
    if (!language || code.length > 32_000 || !hljs.getLanguage(language)) return "";
    try { return hljs.highlight(code, { language, ignoreIllegals: true }).value; } catch { return ""; }
  },
});
markdown.validateLink = href => safeLink(href) !== null;
// Never even create a resource-bearing element in the sanitizer's input.
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index]?.content || "[Image omitted]");
// Preserve table alignment without allowing inline styles through the sanitizer/CSP.
for (const rule of ["th_open", "td_open"]) {
  markdown.renderer.rules[rule] = (tokens, index, options, _env, renderer) => {
    const token = tokens[index]!;
    const alignment = /^text-align:(left|center|right)$/.exec(String(token.attrGet("style") ?? ""))?.[1];
    token.attrs = token.attrs?.filter(([name]) => name !== "style") ?? null;
    if (alignment) token.attrSet("class", `align-${alignment}`);
    return renderer.renderToken(tokens, index, options);
  };
}

function formattedContent(message: Message): HTMLElement {
  const content = document.createElement("div"); content.className = "message-content";
  if (message.format !== "markdown") {
    content.classList.add("message-plain"); content.textContent = message.content;
    return content;
  }
  content.classList.add("message-markdown");
  const fragment = DOMPurify.sanitize(markdown.render(message.content), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ["p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "s", "del", "blockquote", "ul", "ol", "li", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "pre", "code", "span", "a", "sup", "sub"],
    ALLOWED_ATTR: ["href", "class", "start"],
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
  });
  // DOMPurify's diagnostic array can retain removed plaintext nodes/attributes.
  // It is not needed here and must not outlive the preview or an unlocked reader.
  DOMPurify.removed.length = 0;
  for (const element of fragment.querySelectorAll("[class]")) {
    // Only locally generated highlighting/alignment classes survive. No page CSS.
    const classes = Array.from(element.classList).filter(name => /^(?:hljs-[\w-]+|language-[\w+-]+|align-(?:left|center|right))$/.test(name));
    element.removeAttribute("class");
    if (classes.length) element.classList.add(...classes);
  }
  for (const link of fragment.querySelectorAll("a")) {
    const href = safeLink(link.getAttribute("href") ?? "");
    if (!href) { link.replaceWith(...link.childNodes); continue; }
    link.href = href; link.target = "_blank"; link.rel = "noopener noreferrer";
  }
  content.append(fragment);
  for (const pre of content.querySelectorAll("pre")) {
    const code = pre.querySelector("code");
    if (!code) continue;
    const panel = document.createElement("div"); panel.className = "code-panel";
    const bar = document.createElement("div"); bar.className = "code-toolbar";
    const language = Array.from(code.classList).find(name => name.startsWith("language-"))?.slice(9) ?? "Code";
    const label = document.createElement("span"); label.textContent = language;
    const copy = document.createElement("button"); copy.type = "button"; copy.className = "copy-code";
    copy.textContent = "Copy code"; copy.setAttribute("aria-label", "Copy code");
    copy.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(code.textContent ?? ""); copy.textContent = "Copied"; }
      catch { copy.textContent = "Copy unavailable"; }
    });
    bar.append(label, copy); pre.before(panel); panel.append(bar, pre);
  }
  for (const table of content.querySelectorAll("table")) {
    const scroll = document.createElement("div"); scroll.className = "table-scroll";
    scroll.tabIndex = 0; scroll.setAttribute("role", "region"); scroll.setAttribute("aria-label", "Scrollable table");
    table.before(scroll); scroll.append(table);
  }
  return content;
}

// Shared by the pre-save preview and decrypted archive. No keys or storage are
// involved here; callers clear the container on cancel, lock, and page close.
const imageCleanups = new WeakMap<HTMLElement, () => void>();
export function clearConversation(container: HTMLElement): void {
  imageCleanups.get(container)?.(); imageCleanups.delete(container);
  container.replaceChildren();
}

export function renderConversation(container: HTMLElement, conversation: Conversation, provider: Provider, current: () => boolean = () => true): void {
  const checked = validateConversation({ version: conversation.version, sourceUrl: conversation.sourceUrl, messages: conversation.messages });
  const fragment = document.createDocumentFragment();
  const deferred = new Map<HTMLImageElement, { data: string; error: HTMLElement }>();
  for (const message of checked.messages) {
    const section = document.createElement("section"); section.className = `message ${message.role}`;
    const author = document.createElement("div"); author.className = "message-author";
    const avatar = document.createElement("span"); avatar.className = `avatar ${message.role}`;
    avatar.setAttribute("aria-hidden", "true"); avatar.textContent = message.role === "user" ? "Y" : provider === "claude" ? "C" : "G";
    const name = document.createElement("h3"); name.textContent = message.role === "user" ? "You" : providerName(provider);
    author.append(avatar, name); section.append(author);
    for (const [index, attachment] of (message.attachments ?? []).entries()) {
      const figure = document.createElement("figure"); figure.className = "message-image";
      const image = document.createElement("img");
      image.alt = `Attached image ${index + 1}`; image.width = attachment.width; image.height = attachment.height;
      // Reserve the same layout while offscreen without assigning the PNG source.
      image.style.aspectRatio = `${attachment.width} / ${attachment.height}`;
      image.decoding = "async";
      const error = document.createElement("p"); error.className = "image-error";
      error.textContent = "Could not display this image."; error.hidden = true;
      deferred.set(image, { data: attachment.data, error });
      const caption = document.createElement("figcaption");
      caption.textContent = `Image ${index + 1} · ${attachment.width} × ${attachment.height} · page-available still copy`;
      const toggle = document.createElement("button"); toggle.type = "button"; toggle.className = "image-size";
      toggle.textContent = "View actual size"; toggle.setAttribute("aria-pressed", "false");
      toggle.addEventListener("click", () => {
        if (!current()) return;
        const full = figure.classList.toggle("actual-size");
        toggle.textContent = full ? "Fit image" : "View actual size"; toggle.setAttribute("aria-pressed", String(full));
      });
      const viewport = document.createElement("div"); viewport.className = "image-viewport";
      viewport.append(image); figure.append(viewport, caption, error, toggle); section.append(figure);
    }
    if (message.content) section.append(formattedContent(message));
    fragment.append(section);
  }
  clearConversation(container);
  container.replaceChildren(fragment);
  if (!deferred.size) return;
  let active = true;
  const observer = new IntersectionObserver(entries => {
    if (!active) return;
    if (!current()) { dispose(); return; }
    for (const entry of entries) {
      const image = entry.target as HTMLImageElement, item = deferred.get(image);
      if (!item) continue;
      if (entry.isIntersecting && image.isConnected && container.contains(image)) {
        // Only validated inline raster bytes can become a resource. The viewport
        // observer also respects clipping by nested preview/reader scroll panes.
        if (!image.hasAttribute("src")) image.src = `data:image/png;base64,${item.data}`;
      } else {
        image.removeAttribute("src"); item.error.hidden = true;
      }
    }
  }, { root: null, rootMargin: "160px 0px" });
  function dispose(): void {
    if (!active) return;
    active = false; observer.disconnect();
    for (const image of deferred.keys()) {
      image.onload = null; image.onerror = null; image.removeAttribute("src");
    }
    deferred.clear();
  }
  imageCleanups.set(container, dispose);
  for (const [image, item] of deferred) {
    image.onload = () => { if (active && current() && image.hasAttribute("src")) item.error.hidden = true; };
    image.onerror = () => { if (active && current() && image.hasAttribute("src")) item.error.hidden = false; };
    observer.observe(image);
  }
}
