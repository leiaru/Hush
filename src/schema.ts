import { providerForUrl } from "./sites";
import type { Provider } from "./sites";
import { imageByteLength, MAX_IMAGES, MAX_IMAGE_TOTAL_BYTES, MAX_IMAGE_TOTAL_PIXELS, validateImage } from "./image";
import type { ImageAttachment } from "./image";

// Stable v1 wire identifier: preserve compatibility with backups made before the Hush rename.
export const FORMAT = "quiet-vault";
export const ITERATIONS = 600_000;
export const MAX_VAULT_BYTES = 128 * 1024 * 1024;
export const MAX_CHAT_BYTES = 1024 * 1024; // Text budget remains independent of image payloads.
export const MAX_SNAPSHOT_BYTES = 88 * 1024 * 1024;
export const MAX_CAPTURE_TRANSFER_BYTES = MAX_SNAPSHOT_BYTES + 16_384;
export const MAX_MESSAGES = 2000;
export const MAX_RECORDS = 1000;
export const MAX_TITLE = 200;
// Keep the existing profile's storage entry; branding is not a storage migration.
export const STORAGE_KEY = "quietVault";
export const AUTH_HEADER_KEY = "hushAuthHeader";

export type MessageFormat = "plain" | "markdown";
// V1 stays literal; V2 adds formatting; V3 adds encrypted image attachments.
// Message versions are independent of the outer vault's title-encryption version.
export interface Message { role: "user" | "assistant"; content: string; format?: MessageFormat; attachments?: ImageAttachment[] }
export interface Conversation { version: 1 | 2 | 3; sourceUrl: string; messages: Message[] }
export interface Snapshot extends Conversation { provider: Provider; mode: "temporary" | "regular" | "unknown"; suggestedTitle: string }
export interface Sealed { iv: string; ciphertext: string }
// V1 titles are plaintext; V2 titles are separately sealed. Validation enforces the version.
export interface Metadata { id: string; title: string | Sealed; provider: Provider; savedAt: string; messageCount: number }
export interface RecordEntry { meta: Metadata; sealed: Sealed }
export interface Kdf { algorithm: "PBKDF2-SHA-256"; iterations: typeof ITERATIONS; salt: string }
export interface Vault { format: typeof FORMAT; version: 1 | 2; revision: string; kdf: Kdf; check: Sealed; records: RecordEntry[] }

export function requireValue(condition: unknown, message = "Invalid or unsupported vault file."): asserts condition {
  if (!condition) throw new Error(message);
}
function object(value: unknown): Record<string, unknown> {
  requireValue(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, keys: string[]): void {
  requireValue(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function string(value: unknown, max: number): string {
  requireValue(typeof value === "string" && value.length > 0 && value.length <= max);
  return value;
}
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  requireValue(value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value));
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
function base64(value: unknown, minBytes: number, maxBytes: number): string {
  const result = string(value, Math.ceil(maxBytes / 3) * 4);
  requireValue(result.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(result));
  const padding = result.endsWith("==") ? 2 : result.endsWith("=") ? 1 : 0;
  const length = result.length / 4 * 3 - padding;
  requireValue(length >= minBytes && length <= maxBytes);
  // Canonical RFC 4648 padding bits, without allocating/round-tripping the
  // potentially 88 MiB encrypted body merely to validate its encoding.
  if (padding) {
    const last = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(result[result.length - padding - 1]!);
    requireValue(last >= 0 && (last & (padding === 2 ? 15 : 3)) === 0);
  }
  return result;
}
function sealed(value: unknown, maxBytes: number): Sealed {
  const entry = object(value);
  fields(entry, ["iv", "ciphertext"]);
  return { iv: base64(entry.iv, 12, 12), ciphertext: base64(entry.ciphertext, 16, maxBytes) };
}
export function cleanTitle(title: string): string {
  const result = title.trim();
  requireValue(result.length > 0 && result.length <= MAX_TITLE, `Choose a title between 1 and ${MAX_TITLE} characters.`);
  return result;
}
function uuid(value: unknown): string {
  const result = string(value, 36);
  requireValue(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(result));
  return result;
}
function metadata(value: unknown, version: 1 | 2): Metadata {
  const meta = object(value);
  fields(meta, ["id", "title", "provider", "savedAt", "messageCount"]);
  requireValue(meta.provider === "chatgpt" || meta.provider === "claude" || meta.provider === "gemini");
  const savedAt = string(meta.savedAt, 30);
  requireValue(Number.isFinite(Date.parse(savedAt)) && new Date(savedAt).toISOString() === savedAt);
  requireValue(Number.isSafeInteger(meta.messageCount) && Number(meta.messageCount) > 0 && Number(meta.messageCount) <= MAX_MESSAGES);
  // JSON-escaped titles can use six bytes per UTF-16 code unit, plus quotes and GCM tag.
  const title = version === 1 ? string(meta.title, MAX_TITLE) : sealed(meta.title, MAX_TITLE * 6 + 18);
  if (typeof title === "string") requireValue(cleanTitle(title) === title);
  return { id: uuid(meta.id), title, provider: meta.provider, savedAt, messageCount: Number(meta.messageCount) };
}
export function validateRecord(value: unknown, version: 1 | 2): RecordEntry {
  requireValue(version === 1 || version === 2);
  const record = object(value);
  fields(record, ["meta", "sealed"]);
  return { meta: metadata(record.meta, version), sealed: sealed(record.sealed, MAX_SNAPSHOT_BYTES + 16) };
}
export function validateConversation(value: unknown): Conversation {
  const body = object(value);
  fields(body, ["version", "sourceUrl", "messages"]);
  requireValue(body.version === 1 || body.version === 2 || body.version === 3, "This conversation uses an unsupported message format.");
  requireValue(new TextEncoder().encode(JSON.stringify(body)).length <= MAX_SNAPSHOT_BYTES, `This snapshot exceeds the ${MAX_SNAPSHOT_BYTES / (1024 * 1024)} MiB image-snapshot limit.`);
  const sourceUrl = string(body.sourceUrl, 4096);
  requireValue(providerForUrl(sourceUrl), "The snapshot is not from a supported chat site.");
  requireValue(Array.isArray(body.messages) && body.messages.length > 0 && body.messages.length <= MAX_MESSAGES, "No supported messages found, or the chat is too large.");
  let imageCount = 0, imageBytes = 0, imagePixels = 0;
  const messages = body.messages.map(value => {
    const message = object(value);
    fields(message, body.version === 1 ? ["role", "content"] : body.version === 2 ? ["role", "content", "format"] : ["role", "content", "format", "attachments"]);
    requireValue(message.role === "user" || message.role === "assistant");
    requireValue(typeof message.content === "string" && message.content.length <= MAX_CHAT_BYTES && (body.version === 3 || message.content.length > 0));
    const result: Message = { role: message.role, content: message.content };
    if (body.version !== 1) {
      requireValue(message.format === "plain" || message.format === "markdown", "Unsupported message formatting.");
      result.format = message.format;
    }
    if (body.version === 3) {
      requireValue(Array.isArray(message.attachments) && (imageCount += message.attachments.length) <= MAX_IMAGES, `This snapshot exceeds the ${MAX_IMAGES}-image limit. Nothing was omitted.`);
      result.attachments = message.attachments.map(value => {
        const image = validateImage(value);
        imagePixels += image.width * image.height;
        requireValue(imagePixels <= MAX_IMAGE_TOTAL_PIXELS, `This snapshot exceeds the ${MAX_IMAGE_TOTAL_PIXELS / (1024 * 1024)}-megapixel total image limit. Nothing was resized or omitted.`);
        imageBytes += imageByteLength(image);
        requireValue(imageBytes <= MAX_IMAGE_TOTAL_BYTES, `This snapshot exceeds the ${MAX_IMAGE_TOTAL_BYTES / (1024 * 1024)} MiB total image-data limit. Nothing was compressed or omitted.`);
        return image;
      });
      requireValue(!!result.content.trim() || result.attachments.length > 0, "A message has no supported text or images.");
    }
    return result;
  });
  const result: Conversation = { version: body.version, sourceUrl, messages };
  const textOnly = body.version === 3 ? { version: 2, sourceUrl, messages: messages.map(({ attachments: _, ...message }) => message) } : result;
  requireValue(new TextEncoder().encode(JSON.stringify(textOnly)).length <= MAX_CHAT_BYTES, "This snapshot exceeds the 1 MiB text limit.");
  return result;
}
/** A copied, bounded header; deliberately never touches records (including during bootstrap). */
export type AuthHeader = Omit<Vault, "records">;
export function authHeader(value: unknown): AuthHeader {
  const input = object(value);
  requireValue(input.format === FORMAT && (input.version === 1 || input.version === 2));
  const kdf = object(input.kdf);
  fields(kdf, ["algorithm", "iterations", "salt"]);
  requireValue(kdf.algorithm === "PBKDF2-SHA-256" && kdf.iterations === ITERATIONS);
  return { format: FORMAT, version: input.version, revision: uuid(input.revision),
    kdf: { algorithm: "PBKDF2-SHA-256", iterations: ITERATIONS, salt: base64(kdf.salt, 32, 32) },
    check: sealed(input.check, 256) };
}
export const sameVaultKey = (a: AuthHeader | null, b: AuthHeader | null): boolean =>
  JSON.stringify([a?.kdf, a?.check]) === JSON.stringify([b?.kdf, b?.check]);

// Only our deeply frozen output is memoized. Untrusted/mutable input is ALWAYS
// checked, including nonce uniqueness; neither caller objects nor revisions are trusted.
const validatedVaults = new WeakSet<object>();
export function validateVault(value: unknown): Vault {
  if (value && typeof value === "object" && validatedVaults.has(value)) return value as Vault;
  requireValue(new TextEncoder().encode(JSON.stringify(value)).length <= MAX_VAULT_BYTES, "The vault exceeds the 128 MiB local storage limit. Export a backup and remove older snapshots.");
  const input = object(value);
  fields(input, ["format", "version", "revision", "kdf", "check", "records"]);
  requireValue(input.format === FORMAT && (input.version === 1 || input.version === 2));
  const version = input.version;
  const kdf = object(input.kdf);
  fields(kdf, ["algorithm", "iterations", "salt"]);
  requireValue(kdf.algorithm === "PBKDF2-SHA-256" && kdf.iterations === ITERATIONS);
  requireValue(Array.isArray(input.records) && input.records.length <= MAX_RECORDS);
  const records = input.records.map(value => validateRecord(value, version));
  const check = sealed(input.check, 256);
  requireValue(new Set(records.map(record => record.meta.id)).size === records.length);
  const nonces = [check.iv, ...records.flatMap(record => [record.sealed.iv,
    ...(typeof record.meta.title === "string" ? [] : [record.meta.title.iv])])];
  requireValue(new Set(nonces).size === nonces.length, "The vault contains repeated encryption nonces.");
  const result: Vault = {
    format: FORMAT, version, revision: uuid(input.revision),
    kdf: { algorithm: "PBKDF2-SHA-256", iterations: ITERATIONS, salt: base64(kdf.salt, 32, 32) },
    check, records,
  };
  for (const record of records) {
    if (typeof record.meta.title !== "string") Object.freeze(record.meta.title);
    Object.freeze(record.meta); Object.freeze(record.sealed); Object.freeze(record);
  }
  Object.freeze(records); Object.freeze(result.kdf); Object.freeze(check); Object.freeze(result);
  validatedVaults.add(result);
  return result;
}
