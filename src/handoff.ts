import { base64ToBytes, bytesToBase64, MAX_SNAPSHOT_BYTES, requireValue, validateConversation } from "./schema";
import type { Snapshot } from "./schema";
import { providerForUrl } from "./sites";
import { verifyImages } from "./image";

export interface ViewState {
  pending: Snapshot | null;
  title: string;
  manualConfirmed: boolean;
  coverage: "scanned" | "loaded";
  selectedId: string | null;
  search: string;
  renameTitle: string | null;
}
export interface EncryptedViewState { token: string; salt: string; iv: string; ciphertext: string }
const MAX_BYTES = MAX_SNAPSHOT_BYTES + 16_384;
export const MAX_HANDOFF_TRANSFER_BYTES = Math.ceil((MAX_BYTES + 16) / 3) * 4 + 4096;
const encoder = new TextEncoder();
const aad = (token: string, salt: string) => encoder.encode(JSON.stringify(["Hush: one-time view handoff v1", token, salt]));
const validToken = (token: unknown): token is string => typeof token === "string" && /^[0-9a-f-]{36}$/.test(token);

function validateState(input: unknown): ViewState {
  requireValue(!!input && typeof input === "object");
  const state = input as ViewState;
  requireValue(typeof state.title === "string" && state.title.length <= 200);
  requireValue(typeof state.search === "string" && state.search.length <= 2000, "The search query is too long to transfer. Shorten it before changing views.");
  requireValue(state.selectedId === null || validToken(state.selectedId));
  requireValue(state.renameTitle === null || (typeof state.renameTitle === "string" && state.renameTitle.length <= 200));
  requireValue(typeof state.manualConfirmed === "boolean" && ["scanned", "loaded"].includes(state.coverage));
  let pending: Snapshot | null = null;
  if (state.pending !== null) {
    const value = state.pending;
    requireValue(!!value && typeof value === "object");
    const body = validateConversation({ version: value.version, sourceUrl: value.sourceUrl, messages: value.messages });
    requireValue(value.provider === providerForUrl(body.sourceUrl));
    requireValue(["temporary", "regular", "unknown"].includes(value.mode));
    requireValue(typeof value.suggestedTitle === "string" && value.suggestedTitle.length <= 200);
    pending = { ...body, provider: value.provider, mode: value.mode, suggestedTitle: value.suggestedTitle };
  }
  return { pending, title: state.title, manualConfirmed: state.manualConfirmed, coverage: state.coverage, selectedId: state.selectedId, search: state.search, renameTitle: state.renameTitle };
}

export function validateHandoff(value: unknown, token: string, salt: string): EncryptedViewState {
  requireValue(!!value && typeof value === "object", "The preview handoff is unavailable. No snapshot was saved.");
  const input = value as EncryptedViewState;
  requireValue(validToken(token) && input.token === token && input.salt === salt, "This preview belongs to a different vault or view. Nothing was saved.");
  requireValue(typeof input.iv === "string" && input.iv.length === 16 && base64ToBytes(input.iv).length === 12);
  requireValue(typeof input.ciphertext === "string" && input.ciphertext.length <= Math.ceil((MAX_BYTES + 16) / 3) * 4);
  const bytes = base64ToBytes(input.ciphertext);
  requireValue(bytes.length >= 16 && bytes.length <= MAX_BYTES + 16);
  return { token, salt, iv: input.iv, ciphertext: input.ciphertext };
}

export async function sealViewState(key: CryptoKey, salt: string, token: string, state: ViewState): Promise<EncryptedViewState> {
  requireValue(validToken(token));
  const checked = validateState(state);
  if (checked.pending) await verifyImages(checked.pending);
  const bytes = encoder.encode(JSON.stringify(checked));
  try {
    requireValue(bytes.length <= MAX_BYTES, "The unsaved view is too large to transfer. Save or cancel it before changing views.");
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(token, salt), tagLength: 128 }, key, bytes);
    return { token, salt, iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)) };
  } finally { bytes.fill(0); }
}

export async function openViewState(key: CryptoKey, salt: string, input: EncryptedViewState): Promise<ViewState> {
  const envelope = validateHandoff(input, input.token, salt);
  let bytes: Uint8Array | undefined;
  try {
    bytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64ToBytes(envelope.iv), additionalData: aad(envelope.token, salt), tagLength: 128 }, key, base64ToBytes(envelope.ciphertext)));
    const state = validateState(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (state.pending) await verifyImages(state.pending);
    return state;
  } catch { throw new Error("Could not restore the unsaved view. It was not added to your vault."); }
  finally { bytes?.fill(0); }
}
