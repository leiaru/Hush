import { createAuthStorage } from "./auth-storage";
import { AUTH_HEADER_KEY, authHeader } from "./schema";
import { createVaultStore } from "./store";
import { installVaultTransfer } from "./vault-transfer";
import { providerForUrl } from "./sites";
import { createChatConnection } from "./connection";
import { installCaptureBridge } from "./capture-bridge";
import { createPopupLauncher } from "./launch";
import { createPreferenceStore } from "./preference-store";
import { SETTINGS_KEY, PASSKEY_KEY } from "./settings";

const connection = createChatConnection({
  getTab: tabId => chrome.tabs.get(tabId),
  send: (tabId, type) => chrome.tabs.sendMessage(tabId, { type }, { frameId: 0 }),
  async inject(tabId) {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["content.js"], world: "ISOLATED" });
  },
});

const ready = chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
const storage = createAuthStorage({
  async get(keys) { await ready; return chrome.storage.local.get(keys); },
  async set(value) { await ready; await chrome.storage.local.set(value); },
});
const store = createVaultStore(storage);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const projected: Record<string, { newValue?: unknown }> = {};
  for (const name of [SETTINGS_KEY, PASSKEY_KEY]) if (changes[name]) projected[name] = changes[name]!;
  try {
    if (storage.changed(changes)) void store.header().catch(() => undefined);
    if (changes[AUTH_HEADER_KEY] || changes.quietVault) {
      const value = (changes[AUTH_HEADER_KEY] ?? changes.quietVault)!.newValue;
      projected[AUTH_HEADER_KEY] = { newValue: value == null ? null : authHeader(value) };
    }
  } catch {
    // Fail closed in views without shipping malformed or oversized input.
    projected[AUTH_HEADER_KEY] = { newValue: { invalid: true } };
  }
  // Only the worker subscribes to full storage events. Locked views must not
  // receive old/new image-heavy vault objects whenever another view saves.
  if (Object.keys(projected).length) void chrome.runtime.sendMessage({ type: "HUSH_STATE_CHANGED", changes: projected }).catch(() => undefined);
});
const preferences = createPreferenceStore({
  async read() { await ready; return chrome.storage.local.get([SETTINGS_KEY, PASSKEY_KEY]); },
  async write(value) { await ready; await chrome.storage.local.set(value); },
  vault: () => store.header(),
});
function trustedPage(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id || !sender.url || (sender.frameId !== undefined && sender.frameId !== 0)) return false;
  const url = new URL(sender.url), own = new URL(chrome.runtime.getURL("/"));
  return url.protocol === own.protocol && url.host === own.host && url.pathname === "/vault.html";
}
installCaptureBridge(trustedPage, tabId => connection.request(tabId, "PING_HUSH"));
installVaultTransfer(trustedPage, store);
const popupTargets = new Map<number, string>();
const popupUrl = (tabId: number): string => `vault.html?sourceTab=${tabId}`;
async function updateAction(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url && providerForUrl(tab.url)) {
      await chrome.action.enable(tabId);
      await chrome.action.setPopup({ tabId, popup: popupTargets.get(tabId) ?? popupUrl(tabId) });
      return true;
    }
    await chrome.action.disable(tabId);
  } catch { /* Tab closed while resolving. */ }
  return false;
}
const popupLauncher = createPopupLauncher({ open: () => chrome.action.openPopup(), repair: updateAction });
async function openVault(tab: chrome.tabs.Tab): Promise<void> {
  // Page-lock opening may fall back to an archive tab. View handoffs are separate:
  // a failed return must retain its existing tab and unsaved draft.
  if (tab.id === undefined || !await updateAction(tab.id)) throw new Error("The source tab is no longer a supported chat.");
  try { await chrome.action.openPopup({ windowId: tab.windowId }); }
  catch { await chrome.tabs.create({ url: chrome.runtime.getURL(`vault.html?view=full&sourceTab=${tab.id}`) }); }
}
async function returnToToolbar(tabId: number, token: string): Promise<void> {
  if (!Number.isSafeInteger(tabId) || tabId < 0 || !/^[0-9a-f-]{36}$/.test(token)) throw new Error("Invalid view change.");
  let tab: chrome.tabs.Tab;
  try { tab = await chrome.tabs.get(tabId); }
  catch { throw new Error("The source chat is closed. Your unsaved preview is still in this tab."); }
  if (!tab.url || !providerForUrl(tab.url)) throw new Error("The source tab is no longer a supported chat. Your preview is still here.");
  if (popupTargets.has(tabId)) throw new Error("Another Hush view is returning to this popup. Please try again.");
  popupTargets.set(tabId, `${popupUrl(tabId)}&handoff=${token}`);
  try {
    await updateAction(tabId);
    await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
    await popupLauncher.open(tabId);
  } finally {
    popupTargets.delete(tabId);
    await updateAction(tabId); // Subsequent ordinary openings never replay a handoff.
  }
}
async function refreshTab(tabId: number): Promise<void> {
  if (!await updateAction(tabId)) return;
  // Covers tabs opened before installation/reload, without navigating them.
  // Permission failures are explained in the vault, not by interrupting the page.
  try { await connection.request(tabId, "PING_HUSH"); } catch { /* Closed, loading, or access withheld. */ }
}
async function refreshOpenTabs(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.filter(tab => tab.id !== undefined).map(tab => refreshTab(tab.id!)));
}
void chrome.action.disable().then(refreshOpenTabs).catch(() => undefined);
// Register lifecycle events so Chrome wakes the worker after an extension
// reload/update or browser restart, even before the user opens the vault.
chrome.runtime.onInstalled.addListener(() => { void refreshOpenTabs().catch(() => undefined); });
chrome.runtime.onStartup.addListener(() => { void refreshOpenTabs().catch(() => undefined); });
chrome.tabs.onActivated.addListener(({ tabId }) => { void refreshTab(tabId); });
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.url || change.status === "complete") void refreshTab(tabId);
});

chrome.runtime.onMessage.addListener((input: unknown, sender, respond) => {
  if (!input || typeof input !== "object") return;
  const message = input as Record<string, unknown>;
  // Direct view-to-view handshake: the worker neither receives keys nor retains drafts.
  if (["VIEW_READY", "VIEW_CHUNK", "VIEW_ACCEPTED", "VIEW_ABORT"].includes(String(message.type))) return;
  const isPage = trustedPage(sender);
  const isContent = sender.id === chrome.runtime.id && sender.tab?.id !== undefined && !!sender.url && !!providerForUrl(sender.url);
  if (!(isPage || (isContent && (message.type === "OPEN_VAULT" || message.type === "OPEN_ARCHIVE")))) return;
  void (async () => {
    if (message.type === "OPEN_VAULT" && isContent) {
      await ready;
      await openVault(sender.tab!); return null;
    }
    if (message.type === "OPEN_ARCHIVE" && isContent) {
      const tab = await chrome.tabs.get(sender.tab!.id!);
      if (!tab.url || !providerForUrl(tab.url)) throw new Error("The source tab is no longer a supported chat.");
      await chrome.tabs.create({ windowId: tab.windowId, url: chrome.runtime.getURL(`vault.html?view=full&sourceTab=${tab.id}`) });
      return null;
    }
    if (!isPage) throw new Error("This operation is available only in the vault interface.");
    if (message.type === "VAULT_OPENED") {
      if (typeof message.tabId === "number" && Number.isSafeInteger(message.tabId)) popupLauncher.opened(message.tabId);
      return null;
    }
    await ready;
    if (message.type === "OPEN_TOOLBAR") {
      if (typeof message.tabId !== "number" || typeof message.token !== "string") throw new Error("Invalid view change.");
      await returnToToolbar(message.tabId, message.token); return null;
    }
    if (message.type === "CHAT_REQUEST") {
      if (typeof message.tabId !== "number" || (message.request !== "INSPECT_CHAT" && message.request !== "CAPTURE_CHAT")) throw new Error("Invalid chat request.");
      return await connection.request(message.tabId, message.request);
    }
    if (message.type === "READ_AUTH") return await store.header();
    if (message.type === "READ_SETTINGS") return await preferences.read();
    if (message.type === "SET_DURATION") return await preferences.duration(message.minutes);
    if (message.type === "SET_TOUCH_ID") return await preferences.enrollment(message.enrollment, message.expectedEnrollment, message.vaultId, message.vaultCheck);
    if (message.type === "READ_VAULT" || message.type === "COMMIT_VAULT") throw new Error("Reopen Hush to use its bounded vault transfer connection.");
    throw new Error("Unknown request.");
  })().then(value => respond({ ok: true, value }), error => respond({ ok: false, error: error instanceof Error ? error.message : "Local storage operation failed." }));
  return true;
});
