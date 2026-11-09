// Diagnostic vocabulary is CLOSED. Never copy text, HTML, arbitrary attribute
// names/values, classes, URLs, IDs, computed CSS strings, or exception messages.
// This module has no storage, clipboard, network, or passive-observation effects.
const TAGS = ["div", "span", "p", "article", "section", "main", "header", "footer", "aside", "nav", "button", "a", "pre", "code", "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6", "br", "strong", "em", "details", "summary", "svg", "other"] as const;
const MARKERS = {
  "live-turn": "[data-talvt-turn-state]",
  "user-role": '[data-message-author-role="user"], [data-turn="user"]',
  "assistant-role": '[data-message-author-role="assistant"], [data-turn="assistant"]',
  "role-attribute": "[data-message-author-role]",
  "user-bubble": "[data-user-message-bubble]",
  "selection-conversation": "[data-chatgpt-selection-conversation-id]",
  "selection-message": "[data-chatgpt-selection-message-id]",
  "markdown-style": "[data-markdown-text-style]",
  "dil-source": "[data-dil-source-message-id]",
  "dil-message": "[data-dil-message-id]",
  "copy-reference": "[data-chatgpt-copy-reference]",
  "markdown-copy": "[data-markdown-copy]",
  "search-unit": "[data-chatgpt-search-unit-key]",
  "content-search-unit": "[data-content-search-unit-key]",
  "search-message-ids": "[data-chatgpt-search-message-ids]",
  "search-target": "[data-search-result-target]",
  "conversation-role": "[data-conversation-role]",
  "markdown": ".markdown",
  "prose": ".prose",
  "sr-only": ".sr-only",
  "hidden": "[hidden]",
  "aria-hidden": '[aria-hidden="true"]',
  "toolbar": '[role="toolbar"]',
  "streaming": '[data-is-streaming="true"]',
} as const;
type Marker = keyof typeof MARKERS;
interface ElementShape {
  tag: typeof TAGS[number]; markers: Marker[]; children: number; connected: boolean;
  display: "none" | "contents" | "other"; invisible: boolean;
}
export interface LayoutShape {
  tree: { parent: number; element: ElementShape }[];
  treeTruncated: boolean;
  // Nearest parent first; stop at the failing scope or after eight elements.
  witnessPaths: ElementShape[][];
  pathsTruncated: boolean;
}
export interface CaptureDiagnostic {
  format: "hush-capture-layout"; version: 1; provider: "chatgpt";
  phase: "starting" | "earlier" | "verifying";
  reason: "witness-lost-or-changed" | "retry-limit" | "witness-not-captured" | "direct";
  elapsedMs: number; recoveryMs: number; reads: number;
  witnesses: { total: number; disconnected: number; changed: number; notCaptured: number | null };
  initial: LayoutShape; final: LayoutShape;
}
export const diagnosticCount = (value: number): number => Math.min(1_000_000, Math.max(0, Math.floor(value)));

function elementShape(element: Element): ElementShape {
  const tag = element.localName;
  const style = element.ownerDocument.defaultView!.getComputedStyle(element);
  return {
    tag: TAGS.includes(tag as typeof TAGS[number]) ? tag as typeof TAGS[number] : "other",
    markers: (Object.keys(MARKERS) as Marker[]).filter(marker => element.matches(MARKERS[marker])),
    children: diagnosticCount(element.childElementCount), connected: element.isConnected,
    display: style.display === "none" || style.display === "contents" ? style.display : "other",
    invisible: style.visibility === "hidden" || style.visibility === "collapse" || style.opacity === "0",
  };
}

/** A bounded sample of the failing scope, not a DOM dump or a whole-page scan. */
export function describeLayout(scope: Element, witnesses: readonly Text[]): LayoutShape {
  const tree: LayoutShape["tree"] = [];
  const indices = new Map<Element, number>();
  const walker = scope.ownerDocument.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT);
  let node: Element | null = scope;
  while (node && tree.length < 32) {
    const parent = node === scope ? -1 : indices.get(node.parentElement!)!;
    indices.set(node, tree.length);
    tree.push({ parent, element: elementShape(node) });
    node = walker.nextNode() as Element | null;
  }
  let pathsTruncated = witnesses.length > 4;
  const witnessPaths = witnesses.slice(0, 4).map(witness => {
    const path: ElementShape[] = [];
    let ancestor = witness.parentElement;
    while (ancestor && path.length < 8) {
      path.push(elementShape(ancestor));
      if (ancestor === scope) { ancestor = null; break; }
      ancestor = ancestor.parentElement;
    }
    if (ancestor) pathsTruncated = true;
    return path;
  });
  return { tree, treeTruncated: node !== null, witnessPaths, pathsTruncated };
}

function object(value: unknown, keys: string): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
  const expected = keys.split(" "); const actual = Object.keys(value);
  return actual.length === expected.length && actual.every(key => expected.includes(key));
}
const number = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 1_000_000;
const oneOf = (value: unknown, values: readonly string[]): boolean => typeof value === "string" && values.includes(value);
function element(value: unknown): boolean {
  return object(value, "tag markers children connected display invisible") && oneOf(value.tag, TAGS) &&
    Array.isArray(value.markers) && value.markers.length <= Object.keys(MARKERS).length &&
    value.markers.every(marker => oneOf(marker, Object.keys(MARKERS))) && new Set(value.markers).size === value.markers.length &&
    number(value.children) && typeof value.connected === "boolean" && typeof value.invisible === "boolean" &&
    oneOf(value.display, ["none", "contents", "other"]);
}
function layout(value: unknown): boolean {
  return object(value, "tree treeTruncated witnessPaths pathsTruncated") &&
    typeof value.treeTruncated === "boolean" && typeof value.pathsTruncated === "boolean" &&
    Array.isArray(value.tree) && value.tree.length > 0 && value.tree.length <= 32 &&
    value.tree.every((node, index) => object(node, "parent element") &&
      (index === 0 ? node.parent === -1 : number(node.parent) && node.parent < index) && element(node.element)) &&
    Array.isArray(value.witnessPaths) && value.witnessPaths.length <= 4 && value.witnessPaths.every(path =>
      Array.isArray(path) && path.length <= 8 && path.every(element));
}

/** Reject extra keys and free-form strings at both extension-port boundaries. */
export function readCaptureDiagnostic(value: unknown): CaptureDiagnostic | null {
  try {
    if (!object(value, "format version provider phase reason elapsedMs recoveryMs reads witnesses initial final") ||
      value.format !== "hush-capture-layout" || value.version !== 1 || value.provider !== "chatgpt" ||
      !oneOf(value.phase, ["starting", "earlier", "verifying"]) ||
      !oneOf(value.reason, ["witness-lost-or-changed", "retry-limit", "witness-not-captured", "direct"]) ||
      !number(value.elapsedMs) || !number(value.recoveryMs) || !number(value.reads) ||
      !object(value.witnesses, "total disconnected changed notCaptured") || !number(value.witnesses.total) ||
      !number(value.witnesses.disconnected) || !number(value.witnesses.changed) ||
      !(value.witnesses.notCaptured === null || number(value.witnesses.notCaptured)) ||
      !layout(value.initial) || !layout(value.final)) return null;
    if (JSON.stringify(value).length > 128 * 1024) return null;
    return value as unknown as CaptureDiagnostic;
  } catch { return null; }
}

export function captureDiagnosticText(value: CaptureDiagnostic, hushVersion: string): string {
  if (!readCaptureDiagnostic(value) || !/^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(hushVersion)) throw new Error("Invalid capture diagnostic.");
  return JSON.stringify({ hushVersion, ...value }, null, 2);
}
