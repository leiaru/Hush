import { addConversation, createVault, openConversation, openTitles, migrateVault, renameConversation, unlockVault, verifyBackup, vaultIdentity, prepareTouchIdKey, sealPasskeyEnrollment, unlockWithPasskey } from "./crypto";
import { MAX_VAULT_BYTES, validateConversation, validateVault, authHeader, sameVaultKey, AUTH_HEADER_KEY } from "./schema";
import type { Snapshot, Vault, AuthHeader } from "./schema";
import { providerForUrl, providerName } from "./sites";
import type { ChatMode, Provider } from "./sites";
import { clearConversation, renderConversation } from "./render";
import { changeView, configureView, receiveViewState } from "./view";
import { openViewState, sealViewState } from "./handoff";
import type { EncryptedViewState, ViewState } from "./handoff";
import { startCapture, CaptureFailure } from "./capture-client";
import { captureDiagnosticText } from "./capture-diagnostic";
import { createUnlockSession, sessionMinutes } from "./session";
import { defaultSettings, validateSettings, validatePasskeyEnrollment, SETTINGS_KEY, PASSKEY_KEY } from "./settings";
import type { Settings, PasskeyEnrollment } from "./settings";
import { createPasskey, getPasskeySecret, passkeyLabel } from "./passkey";
import { createOpeningAuthentication } from "./opening-auth";
import { verifyImages } from "./image";
import { requestVault } from "./vault-transfer";

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
let vault: Vault | null = null;
let header: AuthHeader | null = null;
let headerLoaded = false;
let archiveReady: Promise<void> = Promise.resolve();
let archiveStatus = "";
let viewTouched = false;
let restoringView = false;
const timing = (stage: string) => {
  performance.clearMarks(`hush:${stage}`);
  performance.mark(`hush:${stage}`); // bounded, structural timings only; no vault data
};
let key: CryptoKey | null = null;
let titles = new Map<string, string>();
let titleRevision: string | null = null;
let migrationFailed = false;
let pending: Snapshot | null = null;
let selectedId: string | null = null;
let sourceTab: number | null = null;
let sourceProvider: Provider | null = null;
let busy = false;
let initialized = false;
let epoch = 0;
let sessionTimer: ReturnType<typeof setTimeout> | undefined;
const session = createUnlockSession();
let settings: Settings = defaultSettings();
let enrollment: PasskeyEnrollment | null = null;
let vaultId: string | null = null;
let setupRequested = false;
let activePasskey: AbortController | null = null;
let enrollingId: string | null = null;
let authentication: "passphrase" | "touchId" | null = null;
let ownCommit: string | null = null;
let activeCapture: ReturnType<typeof startCapture> | null = null;
const vaultTransfers = new Set<() => void>();
let lastCaptureDiagnostic: string | null = null;
let activeMove: AbortController | null = null;
let incomingView: EncryptedViewState | null = null;
let pendingCoverage: "scanned" | "loaded" = "loaded";
const params = new URLSearchParams(location.search);
const openingAuthentication = createOpeningAuthentication(() => void run(unlockPasskey));
configureView(() => void run(moveView));

async function rpc<T>(message: object): Promise<T> {
  const request = message as Parameters<typeof requestVault>[0];
  if (request.type === "READ_VAULT" || request.type === "COMMIT_VAULT") {
    const generation = epoch;
    const transfer = requestVault(request, () => still(generation));
    vaultTransfers.add(transfer.cancel);
    try { return await transfer.result as T; }
    finally { vaultTransfers.delete(transfer.cancel); }
  }
  const result = await chrome.runtime.sendMessage(message);
  if (!result?.ok) throw new Error(result?.error || "The extension could not access local storage.");
  return result.value as T;
}
function notice(message: string, error = false): void {
  $("notice").textContent = message;
  $("notice").classList.toggle("error", error);
  $("notice").hidden = !message;
}
function checkExpiry(): boolean {
  if (key && !session.valid()) { lock(); notice("Your fixed session expired. Unlock Hush again to continue."); return false; }
  return true;
}
function still(generation: number): boolean { checkExpiry(); return generation === epoch; }
function watchExpiry(): void {
  clearTimeout(sessionTimer);
  if (checkExpiry() && key) sessionTimer = setTimeout(watchExpiry, Math.min(60_000, session.remaining()));
}
function beginUnlock(unlocked: CryptoKey, method: "passphrase" | "touchId"): void {
  migrationFailed = false;
  key = unlocked; authentication = method; session.start(settings.sessionMinutes); watchExpiry();
  performance.clearMarks("hush:capture-ready");
  timing("authenticated"); render();
}
function cancelRename(): void {
  $("rename-form").hidden = true;
  $<HTMLFormElement>("rename-form").reset();
  $("rename-record").setAttribute("aria-expanded", "false");
}
function closeReader(): void {
  cancelRename();
  selectedId = null;
  $("reader").hidden = true;
  $("reader-title").textContent = "";
  $("reader-meta").textContent = "";
  clearConversation($("read-content"));
}
function cancelSave(): void {
  pending = null;
  $("save-panel").hidden = true;
  $<HTMLFormElement>("save-form").reset();
  $("snapshot-info").textContent = "";
  clearConversation($("preview-content"));
}
function clearCaptureDiagnostic(): void {
  lastCaptureDiagnostic = null;
  $("capture-diagnostic").hidden = true;
  $("capture-diagnostic-report").textContent = "";
  $("capture-diagnostic-status").textContent = "";
  $("capture-diagnostic-status").hidden = true;
  $<HTMLDetailsElement>("capture-diagnostic-details").open = false;
}
function lock(): void {
  openingAuthentication.cancel();
  activeMove?.abort(); activeMove = null; incomingView = null;
  activeCapture?.cancel(); activeCapture = null;
  $("capture-progress").hidden = true;
  epoch++;
  for (const cancel of vaultTransfers) cancel();
  vaultTransfers.clear();
  key = null; authentication = null; busy = false;
  titles.clear(); titleRevision = null;
  archiveStatus = ""; viewTouched = false; restoringView = false;
  // Retain only already-loaded ciphertext for locked backup export. Every
  // subsequent authentication discards it and reloads before accepting writes.
  $<HTMLInputElement>("search").value = "";
  activePasskey?.abort(); activePasskey = null; setupRequested = false;
  session.clear(); clearTimeout(sessionTimer);
  $<HTMLFormElement>("touch-setup").reset();
  cancelSave(); closeReader(); clearCaptureDiagnostic();
  $<HTMLFormElement>("auth-form").reset();
  $<HTMLFormElement>("restore-form").reset();
  $("restore-panel").hidden = true;
  render();
}
function render(): void {
  $("auth").hidden = !!key;
  document.body.dataset.lockState = key ? "unlocked" : "locked";
  $<HTMLButtonElement>("lock").disabled = !key;
  $("lock").setAttribute("aria-label", key ? "Lock" : "Vault locked");
  $("lock").title = key ? "Lock vault" : "Vault locked";
  $("lock-shackle").setAttribute("d", key ? "M8 10V7a4 4 0 0 1 7.5-2" : "M8 10V7a4 4 0 0 1 8 0v3");
  $("lock-state").textContent = key ? "UNLOCKED" : "LOCKED";
  const exists = !!header || !!enrollment || !headerLoaded;
  $("auth-title").textContent = exists ? "Unlock your vault" : "Create your vault";
  $("auth-description").textContent = exists ? "Enter your passphrase to save or open a conversation." : "Choose a passphrase. Titles and messages are encrypted on this device.";
  $("auth-submit").textContent = busy ? "Working…" : exists ? "Unlock" : "Create vault";
  $("confirm-row").hidden = exists;
  $("create-warning").hidden = exists;
  $<HTMLInputElement>("confirmation").required = !exists;
  $<HTMLInputElement>("passphrase").minLength = exists ? 1 : 12;
  $<HTMLInputElement>("passphrase").autocomplete = exists ? "current-password" : "new-password";
  for (const element of document.querySelectorAll<HTMLInputElement | HTMLButtonElement>("[data-task]")) element.disabled = busy || !initialized;
  $<HTMLButtonElement>("export").disabled = busy || !vault || (vault.version === 1 && !migrationFailed);
  $("export").textContent = vault?.version === 1 && migrationFailed ? "Export original backup" : "Export backup";
  $("export").title = vault?.version === 1 ? "Unlock to encrypt titles before exporting. If upgrade fails, an original-format recovery copy is available." : "Export an encrypted backup";
  $<HTMLButtonElement>("capture").disabled = busy || !key || sourceTab === null || sourceProvider === null;
  $("archive-status").textContent = archiveStatus;
  $("archive-status").hidden = !archiveStatus;
  if (!$<HTMLButtonElement>("capture").disabled && !performance.getEntriesByName("hush:capture-ready").length) timing("capture-ready");
  renderList(); renderSettings();
}
let listGeneration = 0;
function renderList(): void {
  const draw = ++listGeneration;
  const ready = !!key && vault?.version === 2 && titleRevision === vault.revision;
  const input = $<HTMLInputElement>("search");
  input.disabled = busy || !ready;
  input.placeholder = ready ? "Search titles or provider…" : "Unlock to search titles…";
  const search = input.value.toLocaleLowerCase();
  const entries = ready && vault ? vault.records.filter(record => `${titles.get(record.meta.id) ?? ""} ${providerName(record.meta.provider)}`.toLocaleLowerCase().includes(search)) : [];
  $("record-count").textContent = String(vault?.records.length ?? 0);
  const list = $("records"); list.replaceChildren();
  let offset = 0;
  const appendBatch = () => {
    if (draw !== listGeneration || !key || !checkExpiry()) return;
    for (const record of entries.slice(offset, offset + 40)) {
    const button = document.createElement("button"); button.type = "button"; button.className = "record";
    const name = titles.get(record.meta.id)!;
    const title = document.createElement("strong"); title.textContent = name;
    button.title = name;
    const details = document.createElement("small");
    details.textContent = `${providerName(record.meta.provider)} · ${new Date(record.meta.savedAt).toLocaleDateString()} · ${record.meta.messageCount} messages${key ? "" : " · locked"}`;
    button.append(title, details);
    button.disabled = busy;
    button.classList.toggle("selected", record.meta.id === selectedId);
    button.setAttribute("aria-pressed", String(record.meta.id === selectedId));
    button.addEventListener("click", () => void run(generation => showRecord(record.meta.id, generation)));
    const remove = document.createElement("button"); remove.type = "button"; remove.className = "danger delete-conversation";
    remove.textContent = "Delete";
    remove.setAttribute("aria-label", `Delete conversation: ${name}`);
    remove.title = key ? "Delete this conversation from the vault" : "Unlock the vault to delete this conversation";
    remove.disabled = busy || !key;
    remove.addEventListener("click", () => requestDelete(record.meta.id));
    const row = document.createElement("div"); row.className = "record-row";
    row.append(button, remove); list.append(row);
    }
    offset += 40;
    if (offset < entries.length) setTimeout(appendBatch, 0);
  };
  if (entries.length) appendBatch();
  $("empty").hidden = entries.length > 0;
  const locked = !ready && !!vault;
  $("empty").querySelector("p")!.textContent = locked ? "Unlock to see your conversations." : search ? "No matching titles or providers." : "No saved conversations yet.";
  $("empty").querySelector("small")!.textContent = locked ? "Titles are available only in an unlocked view." : search ? "Try a different title or provider." : "Save a chat to start your archive.";
}
async function refreshTitles(generation: number): Promise<boolean> {
  const current = vault, unlocked = key;
  if (!current || !unlocked || !still(generation)) return false;
  const valid = () => still(generation) && vault === current && key === unlocked;
  let decrypted: Map<string, string>;
  try { decrypted = await openTitles(current, unlocked, valid); }
  catch (error) { if (!valid()) return false; throw error; }
  if (!valid()) { decrypted.clear(); return false; }
  titles.clear(); titles = decrypted; titleRevision = current.revision;
  return true;
}
async function showRecord(id: string, generation: number): Promise<void> {
  if (!key || !vault) { notice("Unlock your vault to read this conversation."); $("passphrase").focus(); return; }
  const record = vault.records.find(entry => entry.meta.id === id);
  if (!record) return;
  cancelSave();
  const body = await openConversation(vault, key, record);
  if (!still(generation)) return;
  closeReader(); selectedId = record.meta.id;
  $("reader-title").textContent = titles.get(record.meta.id) ?? "";
  $("reader-meta").textContent = `${providerName(record.meta.provider)} · saved ${new Date(record.meta.savedAt).toLocaleString()} · ${body.messages.length} messages${body.version === 1 ? " · legacy text snapshot" : ""}`;
  renderConversation($("read-content"), body, record.meta.provider, () => still(generation));
  $("reader").hidden = false;
  $("reader").scrollIntoView({ block: "nearest" });
}
async function moveView(generation: number): Promise<void> {
  if (incomingView && !key) throw new Error("Unlock this view before moving its unsaved preview again.");
  const controller = new AbortController(); activeMove = controller;
  try {
    const token = crypto.randomUUID();
    const envelope = key && header ? await sealViewState(key, header.kdf.salt, token, {
      pending, title: $<HTMLInputElement>("chat-title").value,
      manualConfirmed: $<HTMLInputElement>("manual-confirm").checked,
      coverage: pendingCoverage, selectedId, search: $<HTMLInputElement>("search").value,
      renameTitle: $("rename-form").hidden ? null : $<HTMLInputElement>("rename-title").value,
    }) : null;
    if (!still(generation)) return;
    await changeView(params.get("view") === "full", sourceTab, token, envelope, controller.signal, () => still(generation));
  } finally { if (activeMove === controller) activeMove = null; }
}
async function restoreView(state: ViewState, generation: number): Promise<void> {
  $<HTMLInputElement>("search").value = state.search;
  // Preserve selection/unsaved rename, but not decrypted body contents. The
  // user opens the transcript from the list in this independently unlocked view.
  if (state.selectedId && vault?.records.some(record => record.meta.id === state.selectedId)) {
    selectedId = state.selectedId;
    $("reader-title").textContent = titles.get(selectedId) ?? "Saved conversation";
    $("reader-meta").textContent = "Select this conversation in the archive to read its contents.";
    $("reader").hidden = false;
  }
  if (!still(generation)) return;
  if (state.renameTitle !== null && selectedId) {
    $<HTMLInputElement>("rename-title").value = state.renameTitle;
    $("rename-form").hidden = false; $("rename-record").setAttribute("aria-expanded", "true");
  }
  if (state.pending) {
    showSnapshot(state.pending, state.coverage, generation);
    $<HTMLInputElement>("chat-title").value = state.title;
    $<HTMLInputElement>("manual-confirm").checked = state.manualConfirmed;
  }
}
async function run(operation: (generation: number) => Promise<void>): Promise<void> {
  if (!checkExpiry() || busy || !initialized) return;
  const generation = epoch;
  busy = true; notice(""); render();
  try { await operation(generation); }
  catch (error) { if (still(generation)) notice(error instanceof Error ? error.message : "Something went wrong. Nothing was saved.", true); }
  finally { if (still(generation)) { busy = false; render(); void restoreIncoming(generation); } }
}
async function commit(next: Vault, expected: string | null, generation: number): Promise<boolean> {
  if (!still(generation)) return false;
  ownCommit = next.revision;
  try {
    const stored = await rpc<Vault>({ type: "COMMIT_VAULT", vault: next, expectedRevision: expected });
    const nextVault = validateVault(stored), nextId = await vaultIdentity(nextVault);
    // An already-dispatched write may finish while locked, but never restores
    // a key or full archive. Its small header arrives through the worker event.
    if (!still(generation)) return false;
    vault = nextVault; header = authHeader(nextVault); headerLoaded = true; vaultId = nextId;
    titles.clear(); titleRevision = null;
    if (vault.version === 2) migrationFailed = false;
    return true;
  } finally { if (ownCommit === next.revision) ownCommit = null; }
}
async function chatRequest<T>(request: "INSPECT_CHAT" | "CAPTURE_CHAT"): Promise<T> {
  const result = await rpc<{ ok: boolean; value: T; error?: string }>({ type: "CHAT_REQUEST", tabId: sourceTab, request });
  if (!result?.ok) throw new Error(result?.error || "Hush could not read this chat. Try Retry connection.");
  return result.value;
}
async function inspectSource(): Promise<void> {
  $("reconnect").hidden = true;
  if (sourceTab === null) return;
  try {
    const { mode, provider } = await chatRequest<{ mode: ChatMode; provider: Provider | null }>("INSPECT_CHAT");
    sourceProvider = provider;
    if (!sourceProvider) throw new Error("Open a supported ChatGPT, Claude or Gemini page to save a chat.");
    $("source-provider").textContent = providerName(sourceProvider);
    $("source-status").textContent = mode === "temporary" ? "Temporary chat detected." : "Temporary mode is not confirmed. Manual saving is still available after unlocking.";
  } catch (error) {
    sourceProvider = null;
    $("reconnect").hidden = false;
    $("source-status").textContent = error instanceof Error ? error.message : "Could not connect Hush. Check its site access, then choose Retry connection.";
  }
  timing("source-ready"); render();
}

async function readHeader(): Promise<AuthHeader | null> {
  const value = await rpc<unknown>({ type: "READ_AUTH" });
  return value === null ? null : authHeader(value);
}
async function restoreIncoming(generation: number): Promise<void> {
  if (!key || !header || !incomingView || busy || viewTouched || restoringView || !still(generation)) return;
  const encrypted = incomingView, unlocked = key;
  restoringView = true;
  try {
    const state = await openViewState(unlocked, header.kdf.salt, encrypted);
    await archiveReady;
    if (!still(generation) || key !== unlocked || incomingView !== encrypted || viewTouched || busy) return;
    incomingView = null;
    await restoreView(state, generation);
    if (still(generation)) notice("Your unsaved view was restored. Nothing was automatically saved.");
  } catch (error) {
    if (still(generation)) notice(error instanceof Error ? error.message : "Could not restore this view.", true);
  } finally { if (still(generation)) restoringView = false; }
}
function loadTitles(generation: number): void {
  const current = vault;
  void refreshTitles(generation).then(loaded => {
    if (loaded) {
      timing("titles-ready"); archiveStatus = "";
      if (selectedId && titles.has(selectedId)) $("reader-title").textContent = titles.get(selectedId)!;
      render();
    }
  }).catch(() => {
    if (still(generation) && vault === current) {
      lock(); notice("Could not decrypt conversation titles. Unlock again or restore a verified backup.", true);
    }
  });
}
async function finishUnlock(generation: number): Promise<void> {
  const unlocked = key, expected = header;
  if (!unlocked || !expected || !still(generation)) return;
  archiveStatus = "Loading encrypted archive. You can capture a chat now…";
  // Release authentication before full-vault IPC/validation or title work.
  archiveReady = new Promise<void>(resolve => setTimeout(resolve, 0)).then(async () => {
    if (!still(generation) || key !== unlocked) return;
    timing("archive-load-start");
    const current = vault ?? validateVault(await rpc<unknown>({ type: "READ_VAULT" }));
    if (!still(generation) || key !== unlocked) return;
    if (!sameVaultKey(expected, current)) throw new Error("The vault changed while unlocking. Try again.");
    vault = current;
    if (current.version === 1) {
      const upgraded = await migrateVault(current, unlocked, () => still(generation) && vault === current && key === unlocked,
        (done, total) => {
          archiveStatus = `One-time title upgrade: ${done}/${total} conversations verified. Capture is available; saving waits for the upgrade.`;
          $("archive-status").textContent = archiveStatus; $("archive-status").hidden = false;
        });
      if (!still(generation) || !await commit(upgraded, current.revision, generation)) return;
    }
    if (!still(generation) || key !== unlocked) return;
    timing("archive-write-ready");
    archiveStatus = "Loading encrypted titles…";
    loadTitles(generation); // revision-fenced, never holds the write gate
    render();
  }).catch(error => {
    if (!still(generation)) return;
    migrationFailed = vault?.version === 1;
    lock();
    notice(migrationFailed
      ? "Title upgrade could not complete. Reopen Hush to retry, or export an original-format recovery backup; its titles are readable. " + (error instanceof Error ? error.message : "")
      : error instanceof Error ? error.message : "Could not load the archive.", true);
  });
  void restoreIncoming(generation);
}
let touchMessage = "";
const enrolled = () => !!enrollment && (!headerLoaded || (!!vaultId && enrollment.vaultId === vaultId));
function renderSettings(): void {
  $<HTMLSelectElement>("session-duration").value = String(settings.sessionMinutes);
  const deadline = session.deadline();
  $("session-status").textContent = key && deadline
    ? `This view locks at ${new Date(deadline).toLocaleTimeString()}. Changes apply the next time you unlock, not to this session.`
    : `Your next unlock lasts ${settings.sessionMinutes} minutes. Changes apply to future unlocks only.`;
  $("touch-status").textContent = `${enrolled() ? `Configured with “${passkeyLabel(enrollment!.enrollmentId)}”. ` : ""}${touchMessage || "Turn on Touch ID to set up a browser passkey. The switch stays off until a fresh verification unlocks the vault successfully."}`;
  $("touch-toggle").setAttribute("aria-checked", String(enrolled()));
  $("touch-toggle-state").textContent = enrolled() ? "On" : "Off";
  $("touch-setup").hidden = !key || !setupRequested || enrolled();
  $("touch-unlock").hidden = !!key || !enrolled();
  $("touch-unlock").textContent = "Unlock with Touch ID";
  $("touch-progress").hidden = !activePasskey;
  $("touch-progress-status").textContent = activePasskey ? touchMessage : "";
}
async function refreshPreferences(): Promise<void> {
  const result = await rpc<{ settings: unknown; enrollment: unknown }>({ type: "READ_SETTINGS" });
  settings = validateSettings(result.settings); enrollment = validatePasskeyEnrollment(result.enrollment);
}
function closeSettings(): void {
  activePasskey?.abort(); setupRequested = false;
  $<HTMLFormElement>("touch-setup").reset();
  $("settings-panel").hidden = true; $("settings").setAttribute("aria-expanded", "false"); $("settings").focus();
}
$("settings").addEventListener("click", () => {
  if (!$("settings-panel").hidden) { closeSettings(); return; }
  renderSettings(); $("settings-panel").hidden = false; $("settings").setAttribute("aria-expanded", "true"); $("session-duration").focus();
});
$("close-settings").addEventListener("click", closeSettings);
$("settings-panel").addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); closeSettings(); } });
$("duration-form").addEventListener("submit", event => {
  event.preventDefault(); const minutes = sessionMinutes(Number($<HTMLSelectElement>("session-duration").value));
  void run(async generation => {
    const result = await rpc<unknown>({ type: "SET_DURATION", minutes });
    if (!still(generation)) return;
    settings = validateSettings(result); notice("Session length saved. It applies the next time you unlock; this session was not extended.");
  });
});
$("cancel-touch").addEventListener("click", () => activePasskey?.abort());
$("touch-setup").addEventListener("submit", event => {
  event.preventDefault(); const passphrase = $<HTMLInputElement>("touch-passphrase").value; $<HTMLFormElement>("touch-setup").reset();
  void run(async generation => {
    await archiveReady;
    if (!still(generation)) return;
    if (!key || !vault || !vaultId) throw new Error("Unlock Hush with your passphrase before enabling Touch ID.");
    const current = vault, id = vaultId, previous = enrollment, enrollmentId = crypto.randomUUID();
    const controller = new AbortController(); activePasskey = controller; enrollingId = enrollmentId;
    touchMessage = "Checking your vault passphrase before creating a passkey…"; renderSettings();
    let attempted = false, persisted = false, secret: Uint8Array | undefined, verification: Uint8Array | undefined;
    let prepared: CryptoKey | null = null;
    const valid = () => still(generation) && !controller.signal.aborted && vaultId === id;
    try {
      prepared = await prepareTouchIdKey(current, passphrase);
      if (!valid()) return;
      attempted = true; touchMessage = `Creating “${passkeyLabel(enrollmentId)}”. Choose Apple Passwords / iCloud Keychain on this Mac, then use Touch ID.`; renderSettings();
      const created = await createPasskey(id, enrollmentId, controller.signal); secret = created.secret;
      if (!valid()) return;
      if (!secret) {
        touchMessage = "Use Touch ID to obtain this passkey's encryption secret. Hush will then verify it once more before enabling setup."; renderSettings();
        secret = await getPasskeySecret(created.binding, controller.signal);
        if (!valid()) return;
      }
      const wrapped = await sealPasskeyEnrollment(current, prepared, secret, created.binding);
      prepared = null; secret.fill(0); secret = undefined;
      if (!valid()) return;
      touchMessage = "Use Touch ID once more to verify that the new passkey can unlock your vault. Setup is not enabled yet."; renderSettings();
      verification = await getPasskeySecret(created.binding, controller.signal);
      if (!valid()) return;
      await unlockWithPasskey(current, wrapped, verification);
      verification.fill(0); verification = undefined;
      const latest = await readHeader();
      if (!sameVaultKey(current, latest)) throw new Error("The vault changed during setup. Unlock it again before setting up Touch ID.");
      if (!valid()) return;
      const stored = await rpc<unknown>({ type: "SET_TOUCH_ID", enrollment: wrapped, expectedEnrollment: previous?.enrollmentId ?? null, vaultId: id, vaultCheck: current.check });
      persisted = true;
      if (!still(generation)) return;
      enrollment = validatePasskeyEnrollment(stored); setupRequested = false;
      touchMessage = "Touch ID enabled and verified. Keep your passphrase for recovery and backups.";
      if (previous) touchMessage += ` The old “${passkeyLabel(previous.enrollmentId)}” passkey can be removed from its password manager.`;
    } finally {
      prepared = null; secret?.fill(0); verification?.fill(0);
      if (enrollingId === enrollmentId) enrollingId = null;
      if (activePasskey === controller) activePasskey = null;
      if (!persisted && vaultId === id && !activePasskey) {
        if (attempted) touchMessage = `${enrolled() ? "The current passkey setup is unchanged." : "Setup was not enabled."} If “${passkeyLabel(enrollmentId)}” was created, remove only that unused passkey from your password manager. Hush cannot delete it automatically.`;
        else if (still(generation)) touchMessage = "Setup was not enabled. Confirm your vault passphrase to try again.";
      }
      renderSettings();
    }
  });
});
async function unlockPasskey(generation: number): Promise<void> {
    if (!enrollment || !enrolled()) throw new Error("Use your passphrase and configure Touch ID for this vault.");
    const expected = enrollment;
    const controller = new AbortController(); activePasskey = controller;
    touchMessage = "Use Touch ID with this vault's passkey to unlock this view."; renderSettings();
    let secret: Uint8Array | undefined;
    try {
      timing("credential-request");
      secret = await getPasskeySecret(expected, controller.signal);
      if (!still(generation) || controller.signal.aborted) return;
      timing("credential-returned");
      const current = await readHeader();
      if (!current) throw new Error("The vault is no longer available.");
      await refreshPreferences();
      if (!still(generation) || controller.signal.aborted || JSON.stringify(enrollment) !== JSON.stringify(expected)) return;
      const unlocked = await unlockWithPasskey(current, expected, secret);
      const latest = await readHeader();
      await refreshPreferences();
      if (!latest || !sameVaultKey(current, latest)) throw new Error("The vault changed while unlocking. Try again.");
      if (!still(generation) || controller.signal.aborted || JSON.stringify(enrollment) !== JSON.stringify(expected)) return;
      header = latest; headerLoaded = true; vault = null; vaultId = expected.vaultId;
      beginUnlock(unlocked, "touchId"); await finishUnlock(generation);
      if (still(generation)) touchMessage = "This view was unlocked with its passkey. Its fixed session is independent of other views.";
    } catch (error) {
      if (still(generation) && activePasskey === controller) touchMessage = error instanceof Error ? error.message : "Passkey unlock failed. Use your passphrase.";
      throw error;
    } finally { secret?.fill(0); if (activePasskey === controller) activePasskey = null; }
}
function authenticateOpening(): void {
  openingAuthentication.consider({ ready: initialized, visible: document.visibilityState === "visible", focused: document.hasFocus(), eligible: !key && enrolled(), busy });
}
$("touch-unlock").addEventListener("click", () => {
  openingAuthentication.cancel();
  void run(unlockPasskey);
});
async function disableTouchId(generation: number): Promise<void> {
  const previous = enrollment;
  if (!previous || !vaultId || !vault || !confirm(`Turn off Touch ID for this Hush vault? Your passphrase, conversations and backups are unchanged.\n\nThe saved “${passkeyLabel(previous.enrollmentId)}” passkey must be removed separately in your password manager.`)) return;
  if (!still(generation)) return;
  const id = vaultId;
  await rpc({ type: "SET_TOUCH_ID", enrollment: null, expectedEnrollment: previous.enrollmentId, vaultId: id, vaultCheck: vault.check });
  if (enrollment?.enrollmentId === previous.enrollmentId) {
    enrollment = null;
    if (authentication === "touchId") { lock(); notice("Touch ID is off. Unlock with your passphrase."); }
  }
  // Revocation may deliberately lock this view. Show only non-secret cleanup
  // instructions without overwriting a newer vault/enrollment.
  if (vaultId !== id || enrollment) return;
  touchMessage = `Touch ID is off. Hush removed its local wrapped key. Remove “${passkeyLabel(previous.enrollmentId)}” from your password manager separately; other passkeys and backups are unchanged.`;
  setupRequested = false; renderSettings();
}
$("touch-toggle").addEventListener("click", () => {
  if (!checkExpiry() || busy || !initialized) return;
  if (enrolled()) { void run(disableTouchId); return; }
  if (!key) { notice("Unlock your vault with its passphrase, then turn on Touch ID to complete setup."); $("passphrase").focus(); return; }
  setupRequested = true; touchMessage = "Confirm your passphrase below, then create and verify a passkey. Touch ID stays off until both steps succeed.";
  renderSettings(); $("touch-passphrase").focus();
});

$("reconnect").addEventListener("click", () => void run(inspectSource));

$("auth-form").addEventListener("submit", event => {
  openingAuthentication.cancel();
  event.preventDefault();
  const passphrase = $<HTMLInputElement>("passphrase").value;
  const confirmation = $<HTMLInputElement>("confirmation").value;
  $<HTMLFormElement>("auth-form").reset();
  void run(async generation => {
    const current = await readHeader();
    if (!still(generation)) return;
    if (current) {
      const unlocked = await unlockVault(current, passphrase);
      const latest = await readHeader();
      if (!latest || !sameVaultKey(current, latest)) throw new Error("The vault changed while unlocking. Try again.");
      if (!still(generation)) return;
      header = latest; headerLoaded = true; vault = null; vaultId = await vaultIdentity(latest);
      if (!still(generation)) return;
      beginUnlock(unlocked, "passphrase");
    } else {
      if (passphrase !== confirmation) throw new Error("The passphrases do not match.");
      const created = await createVault(passphrase);
      if (!await commit(created.vault, null, generation)) return;
      beginUnlock(created.key, "passphrase");
    }
    await finishUnlock(generation);
  });
});
$("capture").addEventListener("click", () => void run(async generation => {
  if (!key || sourceTab === null) throw new Error("Unlock the vault and open a supported chat first.");
  viewTouched = true; incomingView = null;
  cancelSave(); // A failed recapture must never leave an older snapshot savable.
  let snapshot: Snapshot;
  let coverage: "scanned" | "loaded";
  const guidance = sourceProvider === "chatgpt"
    ? "Hush will scroll through ChatGPT, then return to your position. "
    : sourceProvider ? `Hush will capture only the messages already loaded in ${providerName(sourceProvider)}. It won’t scroll or load earlier history. ` : "";
  $("capture-guidance").textContent = `${guidance}Please don’t scroll or type in the chat during capture. Nothing is saved yet.`;
  $("capture-status").textContent = "Preparing capture…";
  $("capture-progress").hidden = false;
  const job = startCapture(sourceTab, ({ phase, count }) => {
    if (still(generation) && activeCapture === job) $("capture-status").textContent = `${phase === "earlier" ? "Collecting earlier messages" : phase === "verifying" ? "Checking from beginning to end" : "Preparing capture"} · ${count} messages`;
  }, () => still(generation));
  activeCapture = job;
  try { ({ snapshot, coverage } = await job.result); }
  catch (error) {
    if (still(generation) && key && activeCapture === job && error instanceof CaptureFailure && error.diagnostic) {
      // Only the closed diagnostic schema crosses into the copyable report.
      lastCaptureDiagnostic = captureDiagnosticText(error.diagnostic, chrome.runtime.getManifest().version);
      $("capture-diagnostic-report").textContent = lastCaptureDiagnostic;
      $("capture-diagnostic-status").textContent = ""; $("capture-diagnostic-status").hidden = true;
      $("capture-diagnostic").hidden = false;
    }
    if (still(generation) && error instanceof Error && /connect|site access|source tab/i.test(error.message)) $("reconnect").hidden = false;
    throw error;
  } finally {
    if (activeCapture === job) { activeCapture = null; $("capture-progress").hidden = true; }
  }
  if (!still(generation)) return;
  await verifyImages(validateConversation({ version: snapshot.version, sourceUrl: snapshot.sourceUrl, messages: snapshot.messages }));
  if (!still(generation)) return;
  showSnapshot(snapshot, coverage, generation);
}));
function showSnapshot(snapshot: Snapshot, coverage: "scanned" | "loaded", generation: number): void {
  const body = validateConversation({ version: snapshot.version, sourceUrl: snapshot.sourceUrl, messages: snapshot.messages });
  pending = { ...snapshot, ...body }; pendingCoverage = coverage;
  $<HTMLInputElement>("chat-title").value = snapshot.suggestedTitle;
  const provider = providerForUrl(body.sourceUrl)!;
  $("snapshot-info").textContent = coverage === "scanned"
    ? `${body.messages.length} messages collected in a top-to-bottom pass through ${providerName(provider)}. Check the beginning, end and authors before saving. History the site cannot display is not recoverable.`
    : `${body.messages.length} loaded messages from ${providerName(provider)}. Check the authors and preview before saving.`;
  renderConversation($("preview-content"), body, provider, () => still(generation));
  const manual = snapshot.mode !== "temporary";
  $("manual-row").hidden = !manual;
  $<HTMLInputElement>("manual-confirm").required = manual;
  $<HTMLInputElement>("manual-confirm").checked = false;
  $("save-panel").hidden = false;
  $("chat-title").focus();
}
$("save-form").addEventListener("submit", event => {
  event.preventDefault();
  void run(async generation => {
    await archiveReady; // includes one-time v1 upgrade, NOT title loading
    if (!still(generation)) return;
    if (!key || !vault || !pending) throw new Error("Capture a chat and unlock the vault first.");
    if (pending.mode !== "temporary" && !$<HTMLInputElement>("manual-confirm").checked) throw new Error("Confirm manual saving when temporary mode is not detected.");
    const current = vault;
    const next = await addConversation(current, key, $<HTMLInputElement>("chat-title").value, {
      version: pending.version, sourceUrl: pending.sourceUrl, messages: pending.messages,
    });
    if (!await commit(next, current.revision, generation)) return;
    loadTitles(generation);
    cancelSave(); notice("Saved locally · Titles & contents encrypted.");
  });
});
$("rename-record").addEventListener("click", () => {
  if (!checkExpiry() || busy || !key || !vault || !selectedId) return;
  const record = vault.records.find(entry => entry.meta.id === selectedId);
  if (!record) return;
  notice("");
  $<HTMLInputElement>("rename-title").value = titles.get(record.meta.id) ?? "";
  $("rename-form").hidden = false;
  $("rename-record").setAttribute("aria-expanded", "true");
  $("rename-title").focus();
  $<HTMLInputElement>("rename-title").select();
});
$("cancel-rename").addEventListener("click", () => { cancelRename(); $("rename-record").focus(); });
$("rename-form").addEventListener("keydown", event => {
  if (event.key === "Escape" && !busy) {
    event.preventDefault(); cancelRename(); $("rename-record").focus();
  }
});
$("rename-form").addEventListener("submit", event => {
  event.preventDefault();
  void run(async generation => {
    if (!key || !vault || !selectedId) throw new Error("Unlock the vault and open a saved transcript first.");
    const current = vault;
    const id = selectedId;
    const next = await renameConversation(current, key, id, $<HTMLInputElement>("rename-title").value);
    if (!await commit(next, current.revision, generation)) return;
    loadTitles(generation);
    // Closing the reader during encryption must not reopen it or restore its title.
    if (selectedId === id) $("reader-title").textContent = $<HTMLInputElement>("rename-title").value.trim();
    cancelRename();
    notice("Transcript renamed. The new title stays searchable.");
  });
});
function requestDelete(id: string): void {
  void run(async generation => {
    if (!key || !vault) return;
    const current = vault;
    const record = current.records.find(entry => entry.meta.id === id);
    if (!record) return;
    if (!confirm(`Delete “${titles.get(id) ?? "this conversation"}” from this vault?\n\nThis cannot be undone here. Exported backups are not deleted.`)) return;
    const next = { ...current, revision: crypto.randomUUID(), records: current.records.filter(entry => entry.meta.id !== id) };
    if (!await commit(next, current.revision, generation)) return;
    loadTitles(generation);
    if (selectedId === id) closeReader();
    notice("Conversation deleted from this vault. Exported backups are unchanged.");
  });
}
$("delete-record").addEventListener("click", () => { if (selectedId) requestDelete(selectedId); });
$("export").addEventListener("click", () => {
  if (!vault || busy) return;
  if (vault.version === 1 && (!migrationFailed || !confirm("Export the original-format vault for recovery? Its titles are NOT encrypted. Keep this file private and replace it with a new encrypted-title backup after upgrading."))) return;
  const blob = new Blob([JSON.stringify(vault)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a"); link.href = url;
  link.download = `hush-${new Date().toISOString().slice(0, 10)}.hush.json`;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  notice(vault.version === 1
    ? "Original-format backup exported for recovery. Its titles are readable; keep it private."
    : "Backup contains encrypted titles and messages. Provider, dates and counts remain readable. Keep its passphrase safe. A cloud-backed download folder may sync this file.");
});
$("restore").addEventListener("click", () => { $("restore-panel").hidden = false; $("restore-panel").scrollIntoView({ block: "nearest" }); });
$("cancel-restore").addEventListener("click", () => { $("restore-panel").hidden = true; $<HTMLFormElement>("restore-form").reset(); });
$("restore-form").addEventListener("submit", event => {
  event.preventDefault();
  const file = $<HTMLInputElement>("backup-file").files?.[0];
  const passphrase = $<HTMLInputElement>("backup-password").value;
  const confirmed = $<HTMLInputElement>("replace-confirm").checked;
  $<HTMLInputElement>("backup-password").value = "";
  void run(async generation => {
    await archiveReady;
    if (!still(generation)) return;
    if (!file || !confirmed) throw new Error("Choose a backup and confirm replacement first.");
    if (file.size > MAX_VAULT_BYTES) throw new Error("This backup exceeds the 128 MiB vault limit.");
    const imported = validateVault(JSON.parse(await file.text()));
    const importedKey = await verifyBackup(imported, passphrase);
    if (!still(generation)) return;
    const upgraded = await migrateVault(imported, importedKey, () => still(generation));
    if (!still(generation)) return;
    const expected = (await readHeader())?.revision ?? null;
    if (!await commit({ ...upgraded, revision: crypto.randomUUID() }, expected, generation)) return;
    closeReader(); cancelSave(); incomingView = null; beginUnlock(importedKey, "passphrase");
    await finishUnlock(generation);
    if (!still(generation)) return;
    $("restore-panel").hidden = true; $<HTMLFormElement>("restore-form").reset();
    notice("Backup verified and restored locally. Titles and messages are encrypted.");
  });
});
$("lock").addEventListener("click", () => { lock(); notice("Vault locked. Titles and messages are hidden."); });
$("cancel-capture").addEventListener("click", () => activeCapture?.cancel());
$("clear-capture-diagnostic").addEventListener("click", clearCaptureDiagnostic);
$("copy-capture-diagnostic").addEventListener("click", () => void run(async generation => {
  if (!key || !lastCaptureDiagnostic) return;
  const report = lastCaptureDiagnostic;
  try { await navigator.clipboard.writeText(report); }
  catch { throw new Error("Could not copy. Expand Review structure-only report and copy it manually."); }
  if (!still(generation) || !key || lastCaptureDiagnostic !== report) return;
  $("capture-diagnostic-status").textContent = "Diagnostic copied. Share it only if you choose; Hush sent nothing.";
  $("capture-diagnostic-status").hidden = false;
}));
$("cancel-save").addEventListener("click", cancelSave);
$("close-reader").addEventListener("click", closeReader);
$("search").addEventListener("input", renderList);
window.addEventListener("pagehide", lock);
for (const type of ["pointerdown", "keydown", "click", "submit"]) document.addEventListener(type, event => {
  if (!checkExpiry()) { event.preventDefault(); event.stopImmediatePropagation(); }
}, { capture: true });
window.addEventListener("focus", () => { checkExpiry(); authenticateOpening(); });
window.addEventListener("pageshow", () => { checkExpiry(); authenticateOpening(); });
document.addEventListener("visibilitychange", () => { checkExpiry(); authenticateOpening(); });
chrome.runtime.onMessage.addListener((message: unknown, sender) => {
  if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== chrome.runtime.getURL("background.js")) return;
  const event = message as { type?: string; changes?: Record<string, chrome.storage.StorageChange> } | null;
  if (event?.type !== "HUSH_STATE_CHANGED" || !event.changes) return;
  const changes = event.changes;
  if (changes[SETTINGS_KEY]) {
    try { settings = validateSettings(changes[SETTINGS_KEY].newValue); } catch { settings = { version: 1, sessionMinutes: 5 }; }
  }
  if (changes[PASSKEY_KEY]) {
    const previous = JSON.stringify(enrollment);
    try { enrollment = validatePasskeyEnrollment(changes[PASSKEY_KEY].newValue); } catch { enrollment = null; }
    if (previous !== JSON.stringify(enrollment) && enrollment?.enrollmentId !== enrollingId) {
      touchMessage = enrollment ? "Passkey settings changed. Use your passphrase if the saved passkey no longer works." : "Touch ID is off for this vault.";
      setupRequested = false; activePasskey?.abort();
      if (authentication === "touchId") { lock(); notice("Touch ID settings changed. Unlock this view again."); }
    }
  }
  if (changes[AUTH_HEADER_KEY]) {
    try {
      // The worker projects storage events so locked views never receive bodies.
      const value = changes[AUTH_HEADER_KEY]!.newValue;
      const next = value ? authHeader(value) : null;
      if (headerLoaded && next?.revision !== ownCommit && !sameVaultKey(next, header)) {
        lock(); vault = null; vaultId = null; touchMessage = ""; migrationFailed = false;
        notice("The vault was replaced in another view. Unlock it again.");
      }
      header = next; headerLoaded = true;
      if (next) void vaultIdentity(next).then(id => { if (header === next) { vaultId = id; render(); } });
      else { vaultId = null; render(); }
    } catch { lock(); notice("The local vault changed unexpectedly. Reopen Hush; no data was overwritten.", true); }
  }
  renderSettings();
});

async function initializeSource(): Promise<void> {
  try {
    const explicit = params.get("sourceTab");
    if (explicit && /^\d+$/.test(explicit) && Number.isSafeInteger(Number(explicit))) sourceTab = Number(explicit);
    else {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id !== undefined && tab.url && providerForUrl(tab.url)) sourceTab = tab.id;
    }
    if (sourceTab === null) $("source-status").textContent = "Open ChatGPT, Claude or Gemini and use the Hush button to save a chat.";
    else {
      if (params.get("view") !== "full") void rpc({ type: "VAULT_OPENED", tabId: sourceTab }).catch(() => undefined);
      await inspectSource();
    }
  } catch { $("source-status").textContent = "Could not inspect this tab. Retry connection."; }
}
async function initialize(): Promise<void> {
  timing("initialize"); render();
  void initializeSource(); // independent of authentication and archive work
  const generation = epoch;
  try {
    try { await refreshPreferences(); }
    catch { settings = { version: 1, sessionMinutes: 5 }; enrollment = null; notice("Settings could not be read. Passphrase unlock is available with a 5-minute session.", true); }
    if (!still(generation)) return;
    // Credential metadata suffices to initiate WebAuthn even in an old profile.
    // Its assertion begins BEFORE the approved one-time header bootstrap.
    initialized = true; render(); authenticateOpening();
    const loaded = await readHeader();
    if (!still(generation)) return;
    header = loaded; headerLoaded = true;
    vaultId = loaded ? await vaultIdentity(loaded) : null;
    if (!still(generation)) return;
    render();
    const handoff = params.get("handoff");
    if (handoff) {
      void receiveViewState(handoff, loaded?.kdf.salt ?? null,
        value => { if (!viewTouched && still(generation)) incomingView = value; },
        () => { if (still(generation)) { lock(); notice("View change cancelled. No preview was saved."); } }, () => still(generation))
        .then(() => { if (still(generation)) void restoreIncoming(generation); })
        .catch(error => { if (still(generation)) { incomingView = null; notice(error instanceof Error ? error.message : "Could not receive the unsaved view.", true); } });
    }
  } catch (error) {
    notice(error instanceof Error ? error.message : "Could not load authentication metadata.", true);
  }
}
void initialize();
