import { base64ToBytes, bytesToBase64, requireValue } from "./schema";
import { validatePasskeyBinding } from "./settings";
import type { PasskeyBinding, PasskeyEnrollment } from "./settings";

const encoder = new TextEncoder();
const INVALID = "The passkey response could not be verified. Use your passphrase.";
const PRF_MISSING = "This passkey provider did not return an encryption secret. Choose Apple Passwords / iCloud Keychain on this Mac, or use your passphrase.";
const CANCELLED = "Touch ID was cancelled or timed out. Passphrase unlock is still available.";
const TIMEOUT = 120_000;
type PrfOutput = { enabled?: boolean; results?: { first?: unknown } };
type PrfCredential = PublicKeyCredential & { getClientExtensionResults(): AuthenticationExtensionsClientOutputs & { prf?: PrfOutput } };
const random = () => crypto.getRandomValues(new Uint8Array(32));
const url64 = (bytes: Uint8Array) => bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);
export const passkeyLabel = (enrollmentId: string) => `Hush vault ${enrollmentId.slice(0, 8)}`;
function origin(): string {
  requireValue(location.protocol === "chrome-extension:" && /^[a-p]{32}$/.test(location.hostname) && window.top === window, INVALID);
  return `chrome-extension://${location.hostname}`;
}
function active(signal: AbortSignal): void { if (signal.aborted) throw new Error(CANCELLED); }
function prf(credential: PublicKeyCredential): PrfOutput | undefined { return (credential as PrfCredential).getClientExtensionResults().prf; }
function erasePrf(credential: Credential | null): void {
  if (!credential || credential.type !== "public-key") return;
  try { const value = prf(credential as PublicKeyCredential)?.results?.first; if (value instanceof ArrayBuffer) new Uint8Array(value).fill(0); } catch { /* Best effort for a late, malformed result. */ }
}
function secret(credential: PublicKeyCredential, required: boolean): Uint8Array | undefined {
  const extension = prf(credential), value = extension?.results?.first;
  try {
    if (!required) requireValue(extension?.enabled === true, PRF_MISSING);
    if (value === undefined && !required) return undefined;
    requireValue(value instanceof ArrayBuffer && value.byteLength === 32, PRF_MISSING);
    return new Uint8Array(value.slice(0));
  } finally { if (value instanceof ArrayBuffer) new Uint8Array(value).fill(0); }
}
function explain(error: unknown): Error {
  if (error instanceof DOMException) {
    if (error.name === "AbortError" || error.name === "NotAllowedError") return new Error(CANCELLED);
    if (error.name === "NotSupportedError") return new Error("This browser or passkey provider does not support this setup. Use Apple Passwords / iCloud Keychain with PRF support, or your passphrase.");
    if (error.name === "SecurityError") return new Error("The browser did not allow a passkey for this Hush installation. Use your passphrase; do not reinstall Hush.");
    return new Error(INVALID);
  }
  return error instanceof Error ? error : new Error(INVALID);
}
/** An enrolled foreground opening can request one assertion, never registration.
 * No conditional/silent mediation or native bridge. Abort/time bounds also reject a provider that ignores AbortSignal. Late PRF
 * results are erased instead of reviving a cancelled operation. */
async function request(kind: "create" | "get", publicKey: PublicKeyCredentialCreationOptions | PublicKeyCredentialRequestOptions, signal: AbortSignal): Promise<PublicKeyCredential> {
  active(signal);
  requireValue(typeof PublicKeyCredential !== "undefined" && !!navigator.credentials, "Browser passkeys are unavailable. Use your passphrase.");
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let done = false;
    const finish = (value: Credential | null, error?: unknown) => {
      if (done) { erasePrf(value); return; }
      done = true; clearTimeout(timer); signal.removeEventListener("abort", abort);
      if (error || !value || value.type !== "public-key") { erasePrf(value); reject(explain(error ?? new Error(INVALID))); }
      else resolve(value as PublicKeyCredential);
    };
    const abort = () => { finish(null, new Error(CANCELLED)); controller.abort(); };
    const timer = setTimeout(abort, TIMEOUT);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const pending = kind === "create"
        ? navigator.credentials.create({ publicKey: publicKey as PublicKeyCredentialCreationOptions, signal: controller.signal })
        : navigator.credentials.get({ publicKey: publicKey as PublicKeyCredentialRequestOptions, signal: controller.signal });
      void pending.then(value => finish(value), error => finish(null, error));
    } catch (error) { finish(null, error); }
  });
}
async function verifyContext(credential: PublicKeyCredential, challenge: Uint8Array, type: "webauthn.create" | "webauthn.get", data: ArrayBuffer): Promise<Uint8Array> {
  requireValue(credential.authenticatorAttachment === "platform" && credential.rawId.byteLength > 0 && credential.rawId.byteLength <= 1023, INVALID);
  requireValue(credential.id === url64(new Uint8Array(credential.rawId)), INVALID);
  const json = credential.response.clientDataJSON;
  requireValue(json.byteLength > 0 && json.byteLength <= 16_384 && data.byteLength >= 37 && data.byteLength <= 16_384, INVALID);
  const client = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json));
  requireValue(client.type === type && client.challenge === url64(challenge) && client.origin === origin() && client.crossOrigin === false && client.topOrigin === undefined, INVALID);
  const auth = new Uint8Array(data), flags = auth[32]!;
  requireValue((flags & 5) === 5 && (!(flags & 16) || !!(flags & 8)), "The passkey did not confirm user presence and verification. Use your passphrase.");
  // Chromium isolates extension RP IDs using the complete serialized origin.
  // Requests OMIT rp.id/rpId; never claim one of Hush's permitted website hosts.
  const rpHash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(origin())));
  requireValue(equal(auth.subarray(0, 32), rpHash), INVALID);
  return auth;
}
/** ES256 authenticator signatures are DER; Web Crypto expects 64-byte r || s.
 * Restrict to canonical, positive P-256 integers rather than accepting arbitrary
 * ASN.1 or silently treating malformed signatures as already-raw values. */
function rawSignature(buffer: ArrayBuffer): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(buffer);
  requireValue(bytes.length >= 8 && bytes.length <= 72 && bytes[0] === 0x30 && bytes[1] === bytes.length - 2, INVALID);
  const raw = new Uint8Array(64); let position = 2;
  for (let part = 0; part < 2; part++) {
    requireValue(bytes[position++] === 2, INVALID);
    const size = bytes[position++];
    requireValue(size !== undefined && size > 0 && size <= 33 && position + size <= bytes.length, INVALID);
    let value = bytes.subarray(position, position + size); position += size;
    requireValue(!(value[0]! & 0x80), INVALID);
    if (value.length > 1 && value[0] === 0) { requireValue(!!(value[1]! & 0x80), INVALID); value = value.subarray(1); }
    requireValue(value.length <= 32, INVALID); raw.set(value, (part + 1) * 32 - value.length);
  }
  requireValue(position === bytes.length, INVALID); return raw;
}
export async function createPasskey(vaultId: string, enrollmentId: string, signal: AbortSignal): Promise<{ binding: PasskeyBinding; secret?: Uint8Array }> {
  const expectedOrigin = origin(), challenge = random(), salt = random(), userId = random();
  const options: PublicKeyCredentialCreationOptions & { hints: string[] } = {
    challenge, rp: { name: "Hush local vault" },
    user: { id: userId, name: passkeyLabel(enrollmentId), displayName: passkeyLabel(enrollmentId) },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required", userVerification: "required" },
    hints: ["client-device"], timeout: TIMEOUT, attestation: "none",
    extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
  };
  let credential: PublicKeyCredential | null = null, output: Uint8Array | undefined;
  try {
    credential = await request("create", options, signal); active(signal);
    const response = credential.response as AuthenticatorAttestationResponse;
    const auth = await verifyContext(credential, challenge, "webauthn.create", response.getAuthenticatorData());
    requireValue(!!(auth[32]! & 64) && auth.length >= 55 && response.getPublicKeyAlgorithm() === -7, INVALID);
    const length = new DataView(auth.buffer, auth.byteOffset, auth.byteLength).getUint16(53);
    requireValue(length > 0 && auth.length > 55 + length && equal(auth.subarray(55, 55 + length), new Uint8Array(credential.rawId)), INVALID);
    const publicKey = response.getPublicKey(); requireValue(publicKey !== null, INVALID);
    await crypto.subtle.importKey("spki", publicKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const binding = validatePasskeyBinding({ version: 1, method: "webauthn-prf", vaultId, enrollmentId, origin: expectedOrigin,
      credentialId: bytesToBase64(new Uint8Array(credential.rawId)), publicKey: bytesToBase64(new Uint8Array(publicKey)),
      salt: bytesToBase64(salt), userId: bytesToBase64(userId) });
    output = secret(credential, false); active(signal);
    return { binding, secret: output };
  } catch (error) { output?.fill(0); throw explain(error); }
  finally { erasePrf(credential); }
}
export async function getPasskeySecret(value: PasskeyBinding, signal: AbortSignal): Promise<Uint8Array> {
  const { iv: _iv, ciphertext: _ciphertext, ...metadata } = value as PasskeyEnrollment;
  const binding = validatePasskeyBinding(metadata);
  requireValue(binding.origin === origin(), "This passkey belongs to another Hush installation. Use your passphrase and set up Touch ID again.");
  const challenge = random();
  const options: PublicKeyCredentialRequestOptions & { hints: string[] } = {
    challenge, allowCredentials: [{ type: "public-key", id: base64ToBytes(binding.credentialId), transports: ["internal"] }],
    userVerification: "required", hints: ["client-device"], timeout: TIMEOUT,
    extensions: { prf: { eval: { first: base64ToBytes(binding.salt) } } } as AuthenticationExtensionsClientInputs,
  };
  let credential: PublicKeyCredential | null = null, output: Uint8Array | undefined;
  try {
    credential = await request("get", options, signal); active(signal);
    requireValue(bytesToBase64(new Uint8Array(credential.rawId)) === binding.credentialId, INVALID);
    const response = credential.response as AuthenticatorAssertionResponse;
    const auth = await verifyContext(credential, challenge, "webauthn.get", response.authenticatorData);
    requireValue(!(auth[32]! & 64) && (response.userHandle === null || equal(new Uint8Array(response.userHandle), base64ToBytes(binding.userId))), INVALID);
    const key = await crypto.subtle.importKey("spki", base64ToBytes(binding.publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", response.clientDataJSON));
    const signed = new Uint8Array(auth.length + clientHash.length); signed.set(auth); signed.set(clientHash, auth.length);
    requireValue(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, rawSignature(response.signature), signed), INVALID);
    output = secret(credential, true)!; active(signal); return output;
  } catch (error) { output?.fill(0); throw explain(error); }
  finally { erasePrf(credential); }
}
