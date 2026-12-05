import { FORMAT, ITERATIONS, base64ToBytes, bytesToBase64, cleanTitle, requireValue, validateConversation, validateRecord, validateVault, authHeader } from "./schema";
import type { Conversation, Kdf, Metadata, RecordEntry, Sealed, Vault, AuthHeader } from "./schema";
import { providerForUrl } from "./sites";
import { verifyImages } from "./image";
import { validateEnrollment, validatePasskeyBinding, validatePasskeyEnrollment, uuid } from "./settings";
import type { TouchIdEnrollment, PasskeyBinding, PasskeyEnrollment } from "./settings";

const encoder = new TextEncoder();
// Fixed encrypted v1 marker, not display text. Renaming it would break existing vaults.
const CHECK = "Quiet Vault: key verification v1";
const AUTH_ERROR = "Could not unlock: the passphrase is incorrect or the encrypted data was changed/damaged.";
const checkAad = (kdf: Kdf): string => JSON.stringify([FORMAT, 1, "key-check", kdf.algorithm, kdf.iterations, kdf.salt]);
// Keep body AAD compatible with V1 so migration need not rewrite image-heavy bodies.
const recordAad = (meta: Metadata, title: string, kdf: Kdf): string => JSON.stringify([
  FORMAT, 1, "conversation", kdf.salt, meta.id, title, meta.provider, meta.savedAt, meta.messageCount,
]);
const titleAad = (record: RecordEntry, kdf: Kdf): string => JSON.stringify([
  FORMAT, 2, "title", kdf.salt, record.meta.id, record.meta.provider, record.meta.savedAt,
  record.meta.messageCount, record.sealed.iv,
]);
function requireCurrent(valid: () => boolean): void {
  requireValue(valid(), "Title operation cancelled. Unlock the vault again to continue.");
}

async function deriveKey(passphrase: string, kdf: Kdf, extractable = false): Promise<CryptoKey> {
  const bytes = encoder.encode(passphrase);
  try {
    const material = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey({
      name: "PBKDF2", hash: "SHA-256", iterations: kdf.iterations, salt: base64ToBytes(kdf.salt),
    }, material, { name: "AES-GCM", length: 256 }, extractable, ["encrypt", "decrypt"]);
  } finally { bytes.fill(0); } // JS strings themselves cannot be reliably zeroed.
}
async function encrypt(key: CryptoKey, plaintext: string, aad: string): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const bytes = encoder.encode(plaintext);
  try {
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad), tagLength: 128 }, key, bytes);
    return { iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(encrypted)) };
  } finally { bytes.fill(0); }
}
async function decrypt(key: CryptoKey, sealed: Sealed, aad: string): Promise<string> {
  try {
    const plaintext = await crypto.subtle.decrypt({
      name: "AES-GCM", iv: base64ToBytes(sealed.iv), additionalData: encoder.encode(aad), tagLength: 128,
    }, key, base64ToBytes(sealed.ciphertext));
    const bytes = new Uint8Array(plaintext);
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    finally { bytes.fill(0); }
  } catch { throw new Error(AUTH_ERROR); }
}
export async function createVault(passphrase: string): Promise<{ vault: Vault; key: CryptoKey }> {
  requireValue(passphrase.length >= 12, "Use a passphrase of at least 12 characters; several random words are better.");
  const kdf: Kdf = { algorithm: "PBKDF2-SHA-256", iterations: ITERATIONS, salt: bytesToBase64(crypto.getRandomValues(new Uint8Array(32))) };
  const key = await deriveKey(passphrase, kdf);
  const check = await encrypt(key, CHECK, checkAad(kdf));
  return { key, vault: validateVault({ format: FORMAT, version: 2, revision: crypto.randomUUID(), kdf, check, records: [] }) };
}
export async function unlockVault(input: AuthHeader, passphrase: string): Promise<CryptoKey> {
  const vault = authHeader(input);
  const key = await deriveKey(passphrase, vault.kdf);
  requireValue(await decrypt(key, vault.check, checkAad(vault.kdf)) === CHECK, AUTH_ERROR);
  return key;
}
async function readTitle(vault: Vault, key: CryptoKey, record: RecordEntry): Promise<string> {
  if (vault.version === 1) { requireValue(typeof record.meta.title === "string", AUTH_ERROR); return record.meta.title; }
  requireValue(typeof record.meta.title !== "string", AUTH_ERROR);
  try {
    const title: unknown = JSON.parse(await decrypt(key, record.meta.title, titleAad(record, vault.kdf)));
    requireValue(typeof title === "string" && cleanTitle(title) === title, AUTH_ERROR);
    return title;
  } catch { throw new Error(AUTH_ERROR); }
}
export async function openTitle(vault: Vault, key: CryptoKey, input: RecordEntry): Promise<string> {
  const record = validateRecord(input, vault.version);
  // A legacy title has no independent tag; authenticate its body before returning it.
  if (vault.version === 1) await openConversation(vault, key, record);
  return readTitle(vault, key, record);
}
export async function openTitles(input: Vault, key: CryptoKey, valid: () => boolean = () => true): Promise<Map<string, string>> {
  requireCurrent(valid);
  const vault = validateVault(input);
  requireValue(vault.version === 2, "Unlock and upgrade this vault before browsing titles.");
  const titles = new Map<string, string>();
  try {
    for (let offset = 0; offset < vault.records.length; offset += 8) {
      requireCurrent(valid);
      const batch = vault.records.slice(offset, offset + 8);
      const decrypted = await Promise.all(batch.map(record => readTitle(vault, key, record)));
      requireCurrent(valid);
      batch.forEach((record, index) => titles.set(record.meta.id, decrypted[index]!));
    }
    requireCurrent(valid);
    return titles;
  } catch (error) { titles.clear(); throw error; }
}
export async function migrateVault(input: Vault, key: CryptoKey, valid: () => boolean = () => true, progress: (done: number, total: number) => void = () => {}): Promise<Vault> {
  requireCurrent(valid);
  const vault = validateVault(input);
  if (vault.version === 2) return vault;
  requireValue(await decrypt(key, vault.check, checkAad(vault.kdf)) === CHECK, AUTH_ERROR);
  requireCurrent(valid);
  const records: RecordEntry[] = [];
  progress(0, vault.records.length);
  for (const record of vault.records) {
    requireCurrent(valid);
    // Authenticate every old record before an atomic replacement can be committed.
    await openConversation(vault, key, record);
    requireCurrent(valid);
    const title = await encrypt(key, JSON.stringify(record.meta.title), titleAad(record, vault.kdf));
    requireCurrent(valid);
    records.push({ meta: { ...record.meta, title }, sealed: record.sealed });
    progress(records.length, vault.records.length);
  }
  const migrated = validateVault({ ...vault, version: 2, revision: crypto.randomUUID(), records });
  requireCurrent(valid);
  return migrated;
}
export async function addConversation(inputVault: Vault, key: CryptoKey, title: string, input: Conversation): Promise<Vault> {
  const vault = validateVault(inputVault);
  requireValue(vault.version === 2, "Unlock and upgrade this vault before saving.");
  const body = validateConversation(input);
  await verifyImages(body);
  const cleaned = cleanTitle(title), provider = providerForUrl(body.sourceUrl)!;
  const meta: Metadata = { id: crypto.randomUUID(), title: cleaned, provider, savedAt: new Date().toISOString(), messageCount: body.messages.length };
  const sealed = await encrypt(key, JSON.stringify(body), recordAad(meta, cleaned, vault.kdf));
  const encryptedTitle = await encrypt(key, JSON.stringify(cleaned), titleAad({ meta, sealed }, vault.kdf));
  return validateVault({ ...vault, revision: crypto.randomUUID(), records: [{ meta: { ...meta, title: encryptedTitle }, sealed }, ...vault.records] });
}
export async function openConversation(vault: Vault, key: CryptoKey, input: RecordEntry): Promise<Conversation> {
  const record = validateRecord(input, vault.version);
  const title = await readTitle(vault, key, record);
  let decoded: unknown;
  try { decoded = JSON.parse(await decrypt(key, record.sealed, recordAad(record.meta, title, vault.kdf))); }
  catch { throw new Error(AUTH_ERROR); } // Never surface decrypted JSON fragments in an error.
  const body = validateConversation(decoded);
  requireValue(providerForUrl(body.sourceUrl) === record.meta.provider && body.messages.length === record.meta.messageCount, AUTH_ERROR);
  await verifyImages(body);
  return body;
}
export async function renameConversation(input: Vault, key: CryptoKey, id: string, title: string): Promise<Vault> {
  const vault = validateVault(input);
  requireValue(vault.version === 2, "Unlock and upgrade this vault before renaming.");
  const cleaned = cleanTitle(title);
  const record = vault.records.find(entry => entry.meta.id === id);
  requireValue(record, "This snapshot no longer exists. Reopen Hush to refresh the archive.");
  // The decrypted title remains body AAD: reseal both envelopes with fresh IVs.
  const body = await openConversation(vault, key, record);
  const sealed = await encrypt(key, JSON.stringify(body), recordAad(record.meta, cleaned, vault.kdf));
  const encryptedTitle = await encrypt(key, JSON.stringify(cleaned), titleAad({ meta: record.meta, sealed }, vault.kdf));
  const meta = { ...record.meta, title: encryptedTitle };
  return validateVault({
    ...vault, revision: crypto.randomUUID(),
    records: vault.records.map(entry => entry.meta.id === id ? { meta, sealed } : entry),
  });
}
export async function verifyBackup(vault: Vault, passphrase: string): Promise<CryptoKey> {
  const key = await unlockVault(vault, passphrase);
  // Authenticate every record before replacing any existing local vault.
  for (const record of vault.records) await openConversation(vault, key, record);
  return key;
}

/** Stable across record changes, but not another vault/KDF. Never a secret. */
export async function vaultIdentity(input: AuthHeader): Promise<string> {
  const vault = authHeader(input);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(checkAad(vault.kdf))));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}
/** Only explicit Touch ID enrollment rederives an exportable key, after checking
 * the passphrase. Ordinary session keys remain non-exportable. The key and its
 * raw bytes never leave this vault page or go to a passkey provider. */
export async function prepareTouchIdKey(input: Vault, passphrase: string): Promise<CryptoKey> {
  const vault = validateVault(input);
  const key = await deriveKey(passphrase, vault.kdf, true);
  requireValue(await decrypt(key, vault.check, checkAad(vault.kdf)) === CHECK, AUTH_ERROR);
  return key;
}
const touchAad = (vaultId: string, enrollmentId: string) => encoder.encode(JSON.stringify(["Hush: Touch ID wrapping v1", vaultId, enrollmentId]));
async function importWrapping(secret: Uint8Array, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const bytes = new Uint8Array(secret);
  try { return await crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [usage]); }
  finally { bytes.fill(0); }
}
export async function sealTouchIdEnrollment(input: Vault, key: CryptoKey, secret: Uint8Array, enrollmentId: string): Promise<TouchIdEnrollment> {
  requireValue(secret.length === 32 && uuid(enrollmentId));
  const vault = validateVault(input);
  requireValue(await decrypt(key, vault.check, checkAad(vault.kdf)) === CHECK, AUTH_ERROR);
  const vaultId = await vaultIdentity(vault);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  try {
    const wrapping = await importWrapping(secret, "encrypt");
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: touchAad(vaultId, enrollmentId), tagLength: 128 }, wrapping, raw);
    return validateEnrollment({ version: 1, vaultId, enrollmentId, iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)) })!;
  } finally { raw.fill(0); }
}
export async function unlockWithTouchId(input: Vault, value: TouchIdEnrollment, secret: Uint8Array): Promise<CryptoKey> {
  const vault = validateVault(input), item = validateEnrollment(value)!;
  requireValue(secret.length === 32 && item.vaultId === await vaultIdentity(vault), "Touch ID is not configured for this vault. Use your passphrase.");
  try {
    const wrapping = await importWrapping(secret, "decrypt");
    const raw = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64ToBytes(item.iv), additionalData: touchAad(item.vaultId, item.enrollmentId), tagLength: 128 }, wrapping, base64ToBytes(item.ciphertext)));
    try {
      requireValue(raw.length === 32);
      const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
      requireValue(await decrypt(key, vault.check, checkAad(vault.kdf)) === CHECK, AUTH_ERROR);
      return key;
    } finally { raw.fill(0); }
  } catch { throw new Error("Touch ID could not unlock this vault. Use your passphrase, then set up Touch ID again."); }
}

// This is a new, extension-local wrapping envelope, NOT a vault/backup migration.
// Bind all credential metadata as well as vault/enrollment identity to the wrap.
const passkeyAad = (item: PasskeyBinding) => encoder.encode(JSON.stringify([
  "Hush: WebAuthn PRF wrapping v1", item.vaultId, item.enrollmentId, item.origin,
  item.credentialId, item.publicKey, item.salt, item.userId,
]));
export async function sealPasskeyEnrollment(input: Vault, key: CryptoKey, secret: Uint8Array, value: PasskeyBinding): Promise<PasskeyEnrollment> {
  const vault = validateVault(input), binding = validatePasskeyBinding(value);
  requireValue(secret.length === 32 && binding.vaultId === await vaultIdentity(vault));
  requireValue(await decrypt(key, vault.check, checkAad(vault.kdf)) === CHECK, AUTH_ERROR);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  try {
    const wrapping = await importWrapping(secret, "encrypt"), iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: passkeyAad(binding), tagLength: 128 }, wrapping, raw);
    return validatePasskeyEnrollment({ ...binding, iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)) })!;
  } finally { raw.fill(0); }
}
export async function unlockWithPasskey(input: AuthHeader, value: PasskeyEnrollment, secret: Uint8Array): Promise<CryptoKey> {
  const vault = authHeader(input), item = validatePasskeyEnrollment(value)!;
  requireValue(secret.length === 32 && item.vaultId === await vaultIdentity(vault), "This passkey is not configured for this vault. Use your passphrase.");
  try {
    const wrapping = await importWrapping(secret, "decrypt");
    const raw = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64ToBytes(item.iv), additionalData: passkeyAad(item), tagLength: 128 }, wrapping, base64ToBytes(item.ciphertext)));
    try {
      requireValue(raw.length === 32);
      const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
      requireValue(await decrypt(key, vault.check, checkAad(vault.kdf)) === CHECK, AUTH_ERROR);
      return key;
    } finally { raw.fill(0); }
  } catch { throw new Error("The passkey could not unlock this vault. Use your passphrase, then set up Touch ID again."); }
}
