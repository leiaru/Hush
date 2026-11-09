import { providerForUrl } from "./sites";

export type ChatRequest = "PING_HUSH" | "INSPECT_CHAT" | "CAPTURE_CHAT";
export interface ChatTransport {
  getTab(tabId: number): Promise<{ url?: string }>;
  send(tabId: number, type: ChatRequest): Promise<unknown>;
  inject(tabId: number): Promise<void>;
}

const CONNECTION_HELP = "Hush could not connect to this chat. In your browser's extension settings, allow Hush access to this site, then choose Retry connection. You do not need to refresh or leave this conversation.";
const missingReceiver = (error: unknown): boolean => error instanceof Error && /receiving end does not exist|could not establish connection/i.test(error.message);

// Only the background worker owns injection. It never captures a chat as part of
// connecting, and only retries messages that failed before reaching a receiver.
export function createChatConnection(transport: ChatTransport) {
  const repairs = new Map<number, Promise<void>>();
  async function supported(tabId: number): Promise<void> {
    if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error("Invalid source tab.");
    let tab: { url?: string };
    try { tab = await transport.getTab(tabId); }
    catch { throw new Error("The source tab is no longer available. Open Hush from the chat tab again."); }
    if (!tab.url) throw new Error(CONNECTION_HELP); // Withheld host access can hide the URL.
    if (!providerForUrl(tab.url)) throw new Error("The source tab is no longer a supported ChatGPT, Claude or Gemini page.");
  }
  async function repair(tabId: number): Promise<void> {
    let pending = repairs.get(tabId);
    if (!pending) {
      pending = (async () => {
        await supported(tabId);
        try { await transport.inject(tabId); }
        catch { throw new Error(CONNECTION_HELP); }
      })();
      repairs.set(tabId, pending);
    }
    try { await pending; }
    finally { if (repairs.get(tabId) === pending) repairs.delete(tabId); }
  }
  async function send(tabId: number, type: ChatRequest): Promise<unknown> {
    const result = await transport.send(tabId, type);
    // An obsolete/invalidated listener can still exist but no longer answer.
    if (result === undefined || result === null) throw new Error("Could not establish connection with Hush's page script.");
    return result;
  }
  async function request(tabId: number, type: ChatRequest): Promise<unknown> {
    await supported(tabId);
    try { return await send(tabId, type); }
    catch (error) {
      if (!missingReceiver(error)) throw error;
    }
    await repair(tabId);
    // Navigation or a permission change may have happened while injecting.
    await supported(tabId);
    try { return await send(tabId, type); }
    catch (error) {
      if (missingReceiver(error)) throw new Error(CONNECTION_HELP);
      throw error;
    }
  }
  return { request };
}
