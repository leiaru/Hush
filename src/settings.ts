import { sessionMinutes } from "./session";
import type { SessionMinutes } from "./session";
import { base64ToBytes, requireValue } from "./schema";

export const SETTINGS_KEY = "hushSettings";
// Legacy native enrollment is left untouched; browser credentials use a separate key.
export const TOUCH_ID_KEY = "hushTouchId";
export const PASSKEY_KEY = "hushPasskey";
export interface Settings { version: 1; sessionMinutes: SessionMinutes }
export interface TouchIdEnrollment { version: 1; vaultId: string; enrollmentId: string; iv: string; ciphertext: string }
export interface PasskeyBinding {
  version: 1; method: "webauthn-prf"; vaultId: string; enrollmentId: string;
  origin: string; credentialId: string; publicKey: string; salt: string; userId: string;
}
export interface PasskeyEnrollment extends PasskeyBinding { iv: string; ciphertext: string }
export const defaultSettings = (): Settings => ({ version: 1, sessionMinutes: 30 });
export const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export function validateSettings(value: unknown): Settings {
  if (value === undefined || value === null) return defaultSettings();
  const settings = value as Settings;
  requireValue(!!settings && typeof settings === "object" && Object.keys(settings).sort().join() === "sessionMinutes,version" && settings.version === 1, "Hush settings could not be read. No vault data was changed.");
  return { version: 1, sessionMinutes: sessionMinutes(settings.sessionMinutes) };
}
export function validateEnrollment(value: unknown): TouchIdEnrollment | null {
  if (value === undefined || value === null) return null;
  const item = value as TouchIdEnrollment;
  requireValue(!!item && typeof item === "object" && Object.keys(item).sort().join() === "ciphertext,enrollmentId,iv,vaultId,version" && item.version === 1, "Touch ID setup is invalid. Use your passphrase.");
  requireValue(typeof item.vaultId === "string" && /^[0-9a-f]{64}$/.test(item.vaultId) && uuid(item.enrollmentId), "Touch ID setup is invalid. Use your passphrase.");
  requireValue(typeof item.iv === "string" && item.iv.length === 16 && base64ToBytes(item.iv).length === 12);
  requireValue(typeof item.ciphertext === "string" && item.ciphertext.length === 64 && base64ToBytes(item.ciphertext).length === 48);
  return { version: 1, vaultId: item.vaultId, enrollmentId: item.enrollmentId, iv: item.iv, ciphertext: item.ciphertext };
}
export function validatePasskeyBinding(value: unknown): PasskeyBinding {
  const item = value as PasskeyBinding;
  const error = "Passkey setup is invalid. Use your passphrase and set up Touch ID again.";
  requireValue(!!item && typeof item === "object" && Object.keys(item).sort().join() === "credentialId,enrollmentId,method,origin,publicKey,salt,userId,vaultId,version", error);
  requireValue(item.version === 1 && item.method === "webauthn-prf" && typeof item.vaultId === "string" && /^[0-9a-f]{64}$/.test(item.vaultId) && uuid(item.enrollmentId), error);
  requireValue(typeof item.origin === "string" && /^chrome-extension:\/\/[a-p]{32}$/.test(item.origin), error);
  for (const [value, min, max] of [[item.credentialId, 1, 1023], [item.publicKey, 91, 91], [item.salt, 32, 32], [item.userId, 32, 32]] as const) {
    requireValue(typeof value === "string" && value.length <= Math.ceil(max / 3) * 4, error);
    const bytes = base64ToBytes(value);
    requireValue(bytes.length >= min && bytes.length <= max, error);
  }
  return { version: 1, method: "webauthn-prf", vaultId: item.vaultId, enrollmentId: item.enrollmentId, origin: item.origin, credentialId: item.credentialId, publicKey: item.publicKey, salt: item.salt, userId: item.userId };
}
export function validatePasskeyEnrollment(value: unknown): PasskeyEnrollment | null {
  if (value === undefined || value === null) return null;
  requireValue(typeof value === "object" && Object.keys(value).sort().join() === "ciphertext,credentialId,enrollmentId,iv,method,origin,publicKey,salt,userId,vaultId,version", "Passkey setup is invalid. Use your passphrase.");
  const { iv, ciphertext, ...binding } = value as PasskeyEnrollment;
  const checked = validatePasskeyBinding(binding);
  validateEnrollment({ version: 1, vaultId: checked.vaultId, enrollmentId: checked.enrollmentId, iv, ciphertext });
  return { ...checked, iv, ciphertext };
}
