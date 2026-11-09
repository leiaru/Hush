import { MAX_CHAT_BYTES, MAX_MESSAGES } from "./schema";
import type { Message } from "./schema";

export interface CaptureEntry { id: string; message: Message }
const GAP = "Hush could not establish continuous message order while scrolling. No snapshot was saved; this chat layout needs another check.";

// IDs are opaque provider markers (or stable DOM identities), never message text.
// Adjacent overlapping windows contribute ordering constraints. A unique ordering
// is required: guesses, text-based deduplication, and ambiguous merges fail closed.
export class CaptureOrder {
  private messages = new Map<string, Message>();
  private edges = new Map<string, Set<string>>();
  private previous = new Set<string>();
  private bytes = 0;
  get size(): number { return this.messages.size; }
  overlaps(entries: CaptureEntry[]): boolean {
    return !this.previous.size || entries.some(entry => this.previous.has(entry.id));
  }
  assertOverlap(entries: CaptureEntry[]): void {
    if (!this.overlaps(entries)) throw new Error(GAP);
  }
  add(entries: CaptureEntry[]): void {
    const ids = new Set(entries.map(entry => entry.id));
    if (!ids.size || ids.size !== entries.length) throw new Error(GAP);
    this.assertOverlap(entries);
    for (const { id, message } of entries) {
      const old = this.messages.get(id);
      if (old && JSON.stringify(old) !== JSON.stringify(message)) throw new Error("A message changed during capture. Wait for the chat to finish, then try again. No snapshot was saved.");
      if (!old) {
        this.bytes += new TextEncoder().encode(JSON.stringify(message)).length;
        if (this.messages.size >= MAX_MESSAGES || this.bytes > MAX_CHAT_BYTES) throw new Error("This conversation exceeds Hush's 2000-message or 1 MiB snapshot limit. Nothing was truncated or saved.");
        this.messages.set(id, message); this.edges.set(id, new Set());
      }
    }
    for (let i = 1; i < entries.length; i++) this.edges.get(entries[i - 1]!.id)!.add(entries[i]!.id);
    this.previous = ids;
  }
  finish(verified: ReadonlySet<string>): Message[] {
    if (verified.size !== this.messages.size || [...this.messages.keys()].some(id => !verified.has(id))) throw new Error("The conversation changed or messages were missing on the verification pass. No snapshot was saved.");
    const indegree = new Map([...this.messages.keys()].map(id => [id, 0]));
    for (const next of this.edges.values()) for (const id of next) indegree.set(id, indegree.get(id)! + 1);
    const ready = [...indegree].filter(([, degree]) => degree === 0).map(([id]) => id);
    const result: Message[] = [];
    while (ready.length) {
      if (ready.length !== 1) throw new Error(GAP);
      const id = ready.pop()!; result.push(this.messages.get(id)!);
      for (const next of this.edges.get(id)!) {
        const degree = indegree.get(next)! - 1; indegree.set(next, degree);
        if (degree === 0) ready.push(next);
      }
    }
    if (result.length !== this.messages.size) throw new Error(GAP);
    return result;
  }
}
