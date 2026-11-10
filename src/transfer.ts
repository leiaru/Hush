// Each JSON frame stays well below Chrome's 64 MiB message ceiling, even when
// escaping expands its string. One bounded payload per direction and port.
export const CHUNK_UNITS = 1024 * 1024;
const encoder = new TextEncoder();
const invalid = () => new Error("Invalid or incomplete local transfer. Nothing was accepted.");
function requireTransfer(ok: unknown): asserts ok { if (!ok) throw invalid(); }
function fields(value: unknown, keys: string): asserts value is Record<string, unknown> {
  requireTransfer(value && typeof value === "object" && !Array.isArray(value));
  requireTransfer(Object.keys(value).sort().join(" ") === keys.split(" ").sort().join(" "));
}
function endOfChunk(text: string, start: number): number {
  let end = Math.min(start + CHUNK_UNITS, text.length);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return end;
}
export function isJsonFrame(value: unknown): boolean {
  return !!value && typeof value === "object" && ["JSON_BEGIN", "JSON_CHUNK", "JSON_END"].includes((value as { type: string }).type);
}

export class JsonWriter {
  private text: string;
  private offset = 0;
  private sequence = 0;
  private bytes = 0;
  constructor(value: unknown, maximum: number) {
    this.text = JSON.stringify(value);
    requireTransfer(typeof this.text === "string" && this.text.length > 0 && this.text.length <= maximum);
    for (let start = 0; start < this.text.length;) {
      const end = endOfChunk(this.text, start);
      this.bytes += encoder.encode(this.text.slice(start, end)).length;
      requireTransfer(this.bytes <= maximum); start = end;
    }
  }
  next(): Record<string, unknown> {
    requireTransfer(this.text.length > 0);
    const seq = this.sequence++;
    if (seq === 0) return { type: "JSON_BEGIN", seq, length: this.text.length, bytes: this.bytes };
    if (this.offset === this.text.length) {
      this.clear(); return { type: "JSON_END", seq };
    }
    const end = endOfChunk(this.text, this.offset);
    const data = this.text.slice(this.offset, end); this.offset = end;
    return { type: "JSON_CHUNK", seq, data };
  }
  clear(): void { this.text = ""; }
}

// The capture bridge validates framing without retaining or assembling plaintext.
export class JsonReader {
  private sequence = 0;
  private length = 0;
  private bytes = 0;
  private unitsRead = 0;
  private bytesRead = 0;
  private ended = false;
  private parts: string[] = [];
  constructor(private maximum: number, private retain = true) {}
  push(value: unknown): { done: boolean; value?: unknown } {
    try { return this.accept(value); }
    catch (error) { this.clear(); throw error; }
  }
  private accept(value: unknown): { done: boolean; value?: unknown } {
    requireTransfer(!this.ended && isJsonFrame(value));
    const frame = value as Record<string, unknown>;
    requireTransfer(frame.seq === this.sequence++);
    if (frame.type === "JSON_BEGIN") {
      fields(frame, "type seq length bytes");
      requireTransfer(frame.seq === 0 && Number.isSafeInteger(frame.length) && Number.isSafeInteger(frame.bytes));
      this.length = frame.length as number; this.bytes = frame.bytes as number;
      requireTransfer(this.length > 0 && this.length <= this.bytes && this.bytes <= this.maximum && this.bytes <= this.length * 3);
    } else if (frame.type === "JSON_CHUNK") {
      fields(frame, "type seq data");
      requireTransfer(this.length > 0 && typeof frame.data === "string");
      const remaining = this.length - this.unitsRead;
      requireTransfer(frame.data.length > 0 && frame.data.length <= CHUNK_UNITS && frame.data.length <= remaining);
      requireTransfer(frame.data.length === remaining || frame.data.length >= CHUNK_UNITS - 1);
      requireTransfer(frame.data.length === remaining || !/[\uD800-\uDBFF]/.test(frame.data[frame.data.length - 1]!));
      this.unitsRead += frame.data.length; this.bytesRead += encoder.encode(frame.data).length;
      requireTransfer(this.bytesRead <= this.bytes);
      if (this.retain) this.parts.push(frame.data);
    } else {
      fields(frame, "type seq");
      requireTransfer(this.length > 0 && this.unitsRead === this.length && this.bytesRead === this.bytes);
      const text = this.retain ? this.parts.join("") : "";
      this.clear();
      return { done: true, value: this.retain ? JSON.parse(text) : undefined };
    }
    return { done: false };
  }
  clear(): void { this.parts.length = 0; this.ended = true; }
}

export async function sendJson(port: chrome.runtime.Port, value: unknown, maximum: number, current: () => boolean = () => true, signal?: AbortSignal): Promise<void> {
  const check = () => { if (signal?.aborted || !current()) throw new Error("Local transfer cancelled."); };
  check();
  const writer = new JsonWriter(value, maximum);
  let waiting: { seq: number; final: boolean; resolve: () => void; reject: (error: Error) => void } | undefined;
  let failure: Error | undefined, completed = false;
  const fail = (error: Error) => { if (!completed) { failure = error; waiting?.reject(error); } };
  const abort = () => fail(new Error("Local transfer cancelled."));
  const disconnect = () => { void chrome.runtime.lastError; fail(new Error("Local transfer disconnected. Nothing was accepted.")); };
  const acknowledge = (message: unknown) => {
    if (!message || typeof message !== "object" || (message as { type?: unknown }).type !== "JSON_ACK") return;
    try {
      check(); fields(message, "type seq");
      requireTransfer(waiting && message.seq === waiting.seq);
      const next = waiting; waiting = undefined; completed = next.final; next.resolve();
    } catch (error) { fail(error instanceof Error ? error : invalid()); }
  };
  port.onMessage.addListener(acknowledge); port.onDisconnect.addListener(disconnect);
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => fail(new Error("Local transfer timed out. Nothing was accepted.")), 180_000);
  try {
    while (true) {
      check(); if (failure) throw failure;
      const frame = writer.next();
      await new Promise<void>((resolve, reject) => {
        waiting = { seq: frame.seq as number, final: frame.type === "JSON_END", resolve, reject }; port.postMessage(frame);
      });
      if (completed) return;
      check(); if (failure) throw failure;
    }
  } finally {
    writer.clear(); waiting = undefined; clearTimeout(timer);
    port.onMessage.removeListener(acknowledge); port.onDisconnect.removeListener(disconnect);
    signal?.removeEventListener("abort", abort);
  }
}
