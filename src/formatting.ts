import TurndownService from "turndown";
import { safeLink } from "./links";
import type { Message } from "./schema";

const OMIT = 'button, [role="button"], [role="toolbar"], script, style, svg, img, picture, iframe, object, embed, canvas, audio, video, noscript, input, textarea, select, nav, aside, .sr-only, .screen-reader-only, [contenteditable], [aria-hidden="true"], [hidden]';
const TAGS = new Set("p div section br hr strong b em i u del s strike h1 h2 h3 h4 h5 h6 ul ol li blockquote pre code a table thead tbody tfoot tr th td sup sub span".split(" "));
const RICH = "strong,b,em,i,del,s,strike,h1,h2,h3,h4,h5,h6,ul,ol,blockquote,pre,code,table,a,hr";

export interface FormattingOptions {
  omit?: (element: Element) => boolean;
  codeLanguage?: (pre: Element) => string | undefined;
  line?: (element: Element) => boolean;
}
function omitted(element: Element, options: FormattingOptions = {}): boolean {
  if (element.matches(OMIT) || options.omit?.(element)) return true;
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  return style?.display === "none" || style?.visibility === "hidden" || style?.visibility === "collapse" || style?.opacity === "0";
}
function codeText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof Element) || omitted(node)) return "";
  if (node.tagName === "BR") return "\n";
  return Array.from(node.childNodes, codeText).join("");
}

// Construct a new, resource-free semantic tree. Never clone a live page subtree
// or parse its HTML: even detached image clones can trigger network requests.
function semanticCopy(element: Element, options: FormattingOptions = {}): HTMLElement {
  const output = element.ownerDocument.createElement("div");
  const doc = element.ownerDocument;
  function copy(node: Node, parent: Node): void {
    if (node.nodeType === Node.TEXT_NODE) { parent.appendChild(doc.createTextNode(node.textContent ?? "")); return; }
    if (!(node instanceof Element) || omitted(node, options)) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "pre") {
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      const source = node.querySelector("code") ?? node;
      const language = /(?:^|\s)language-([\w+-]+)/.exec(source.className)?.[1] ?? options.codeLanguage?.(node);
      if (language) code.className = `language-${language}`;
      code.textContent = codeText(source);
      pre.append(code); parent.appendChild(pre); return;
    }
    const line = options.line?.(node);
    const target = doc.createElement(line ? "span" : TAGS.has(tag) ? tag : "span");
    if (tag === "a") {
      const href = safeLink(node.getAttribute("href") ?? "", doc.location?.href);
      if (href && node.hasAttribute("href")) target.setAttribute("href", href);
    }
    if (tag === "ol" && /^\d{1,6}$/.test(node.getAttribute("start") ?? "")) target.setAttribute("start", node.getAttribute("start")!);
    if (tag === "th" || tag === "td") {
      const align = node.getAttribute("align") ?? doc.defaultView?.getComputedStyle(node).textAlign ?? "";
      if (/^(left|right|center)$/.test(align)) target.setAttribute("align", align);
    }
    for (const child of node.childNodes) copy(child, target);
    if (line) target.appendChild(doc.createElement("br"));
    parent.appendChild(target);
  }
  copy(element, output);
  return output;
}

function plainText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof Element)) return "";
  if (node.tagName === "BR") return "\n";
  const text = Array.from(node.childNodes, plainText).join("");
  return /^(P|DIV|SECTION)$/.test(node.tagName) ? `\n${text}\n` : text;
}

function converter(): TurndownService {
  const service = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-", emDelimiter: "*", preformattedCode: true });
  service.addRule("strikethrough", { filter: node => /^(DEL|S|STRIKE)$/.test(node.tagName), replacement: content => `~~${content}~~` });
  service.addRule("safeCodeFence", {
    filter: "pre",
    replacement(_content, node) {
      const code = node.querySelector("code") ?? node;
      const text = code.textContent ?? "";
      let longest = 2;
      for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
      const fence = "`".repeat(longest + 1);
      const language = /(?:^|\s)language-([\w+-]+)/.exec(code.className)?.[1] ?? "";
      return `\n\n${fence}${language}\n${text.replace(/\n$/, "")}\n${fence}\n\n`;
    },
  });
  service.addRule("safeLinks", {
    filter: "a",
    replacement(content, node) {
      const href = safeLink(node.getAttribute("href") ?? "");
      if (!href) return content;
      const destination = href.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/</g, "%3C").replace(/>/g, "%3E");
      return `[${content}](${destination})`;
    },
  });
  // Handle headerless tables too, without ever keeping raw HTML. Markdown has
  // no rowspan/colspan semantics; preserve cell contents in their visible order.
  service.addRule("textTables", {
    filter: "table",
    replacement(_content, node) {
      const rows = Array.from((node as HTMLTableElement).rows).filter(row => row.closest("table") === node);
      if (!rows.length) return "";
      const width = Math.max(...rows.map(row => row.cells.length));
      if (!width) return "";
      const line = (cells: string[]) => `| ${Array.from({ length: width }, (_, index) => cells[index] ?? "").join(" | ")} |`;
      const rendered = rows.map(row => line(Array.from(row.cells, cell =>
        service.turndown(cell).replace(/\n+/g, " ").replace(/\|/g, "\\|"),
      )));
      const heading = rows[0]!.parentElement?.tagName === "THEAD" || Array.from(rows[0]!.cells).every(cell => cell.tagName === "TH");
      const head = heading ? rendered.shift()! : line([]);
      const border = line(Array.from({ length: width }, (_, index) => {
        const align = rows[0]!.cells[index]?.getAttribute("align");
        return align === "center" ? ":---:" : align === "right" ? "---:" : align === "left" ? ":---" : "---";
      }));
      return `\n\n${[head, border, ...rendered].join("\n")}\n\n`;
    },
  });
  return service;
}

export function unclaimedTextNodes(element: Element, boundaries: ReadonlySet<Element>, options: FormattingOptions = {}): Text[] {
  const result: Text[] = [];
  function visit(node: Node): void {
    if (node.nodeType === Node.TEXT_NODE) { if (node.textContent?.trim()) result.push(node as Text); return; }
    if (!(node instanceof Element) || boundaries.has(node) || omitted(node, options)) return;
    for (const child of node.childNodes) visit(child);
  }
  visit(element); return result;
}

function formatTree(tree: HTMLElement, role: Message["role"]): Message {
  // Literal user input stays literal, including typed Markdown/HTML. Only real
  // semantic formatting in the rendered DOM is converted to Markdown.
  if (role === "user" && !tree.querySelector(RICH)) {
    return { role, format: "plain", content: plainText(tree).replace(/^\n+|\n+$/g, "") };
  }
  return { role, format: "markdown", content: converter().turndown(tree) };
}

export function formattedMessage(element: Element, role: Message["role"], options: FormattingOptions = {}): Message {
  return formatTree(semanticCopy(element, options), role);
}

/** Capture-local only. Rebuild the safe semantic tree on every read so text,
 * formatting, CSS visibility, links and replacement nodes invalidate reuse.
 * Never cache by message text/ID alone or retain a cache between captures. */
export function createMessageFormatter(): typeof formattedMessage {
  const cache = new WeakMap<Element, { role: Message["role"]; signature: string; message: Message }>();
  return (element, role, options = {}) => {
    const tree = semanticCopy(element, options);
    const signature = tree.innerHTML;
    const previous = cache.get(element);
    if (previous?.role === role && previous.signature === signature) return previous.message;
    const message = formatTree(tree, role);
    cache.set(element, { role, signature, message });
    return message;
  };
}
