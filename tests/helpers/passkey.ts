// Software-only WebAuthn double. Real ECDSA signatures, but synthetic credential,
// PRF output and verification flags. Never invokes an OS/authenticator API.
export interface FakePasskeyState {
  mode: string;
  requests: { op: string; options: PublicKeyCredentialCreationOptions | PublicKeyCredentialRequestOptions }[];
  release: (() => Promise<void>) | null;
  outputs: Uint8Array[];
}
declare global { interface Window { fakePasskey: FakePasskeyState } }
export async function installFakePasskeys(jwk: JsonWebKey): Promise<void> {
  const state: FakePasskeyState = { mode: "ok", requests: [], release: null, outputs: [] };
  window.fakePasskey = state;
  // Install the API double synchronously, before any await or application code.
  const material = (async () => {
    const privateKey = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const { d: _d, ...publicJwk } = jwk;
    publicJwk.key_ops = ["verify"];
    const publicKey = await crypto.subtle.importKey("jwk", publicJwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
    return { privateKey, spki: await crypto.subtle.exportKey("spki", publicKey) };
  })();
  const encoder = new TextEncoder();
  const bytes = (value: BufferSource): Uint8Array<ArrayBuffer> => new Uint8Array(value instanceof ArrayBuffer ? value : new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  const b64 = (value: Uint8Array) => btoa(String.fromCharCode(...value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const der = (signature: ArrayBuffer) => {
    const raw = new Uint8Array(signature), parts: number[][] = [];
    for (const slice of [raw.slice(0, 32), raw.slice(32)]) {
      const value = [...slice]; while (value.length > 1 && value[0] === 0) value.shift();
      if (value[0]! & 128) value.unshift(0);
      parts.push([2, value.length, ...value]);
    }
    const body = parts.flat(); return new Uint8Array([48, body.length, ...body]).buffer;
  };
  async function respond(op: string, options: PublicKeyCredentialCreationOptions | PublicKeyCredentialRequestOptions): Promise<Credential> {
    const { privateKey, spki } = await material;
    if (state.mode === "cancel") throw new DOMException("Synthetic cancellation", "NotAllowedError");
    if (state.mode === "missing") throw new DOMException("Synthetic missing credential/provider", "NotSupportedError");
    const create = op === "create", get = options as PublicKeyCredentialRequestOptions;
    const rawId = create ? new Uint8Array(32).fill(9) : bytes(get.allowCredentials![0]!.id).slice();
    if (state.mode === "wrong_id") rawId[0] = rawId[0]! ^ 1;
    const origin = `chrome-extension://${location.hostname}`;
    const clientDataJSON = encoder.encode(JSON.stringify({ type: create ? "webauthn.create" : "webauthn.get",
      challenge: state.mode === "wrong_challenge" ? "wrong" : b64(bytes(options.challenge)),
      origin: state.mode === "wrong_origin" ? "https://example.com" : origin,
      crossOrigin: state.mode === "cross_origin" })).buffer;
    const auth = new Uint8Array(create ? 55 + rawId.length + 1 : 37);
    auth.set(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(state.mode === "wrong_rp" ? "https://example.com" : origin))));
    auth[32] = (create ? 64 : 0) | (state.mode === "no_uv" ? 1 : 5);
    if (create) { new DataView(auth.buffer).setUint16(53, rawId.length); auth.set(rawId, 55); }
    const first = new Uint8Array(state.mode === "short_prf" ? 31 : 32).fill(state.mode === "wrong_secret" && !create ? 8 : 7);
    state.outputs.push(first);
    const extension = state.mode === "no_prf" ? {} : { prf: { ...(create ? { enabled: true } : {}),
      ...(state.mode === "get_only" && create ? {} : { results: { first: first.buffer } }) } };
    const base = { type: "public-key", id: b64(rawId), rawId: rawId.buffer,
      authenticatorAttachment: state.mode === "external" ? "cross-platform" : "platform", getClientExtensionResults: () => extension };
    if (create) return { ...base, response: { clientDataJSON, getAuthenticatorData: () => auth.buffer,
      getPublicKeyAlgorithm: () => -7, getPublicKey: () => spki } } as unknown as Credential;
    const signed = new Uint8Array(auth.length + 32); signed.set(auth);
    signed.set(new Uint8Array(await crypto.subtle.digest("SHA-256", clientDataJSON)), auth.length);
    const signature = der(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, signed));
    if (state.mode === "bad_signature") new Uint8Array(signature)[signature.byteLength - 1]! ^= 1;
    return { ...base, response: { clientDataJSON, authenticatorData: auth.buffer, signature,
      userHandle: state.mode === "wrong_user" ? new Uint8Array(32).fill(3).buffer : null } } as unknown as Credential;
  }
  function invoke(op: string, options: CredentialCreationOptions | CredentialRequestOptions): Promise<Credential> {
    const publicKey = options.publicKey!;
    state.requests.push({ op, options: publicKey });
    if (state.mode === "hold" || (state.mode === "hold_create" && op === "create") || (state.mode === "hold_get" && op === "get")) {
      // Deliberately ignore AbortSignal to exercise late-provider-result guards.
      return new Promise((resolve, reject) => { state.release = () => respond(op, publicKey).then(resolve, reject); });
    }
    return respond(op, publicKey);
  }
  Object.defineProperty(navigator, "credentials", { configurable: true, value: {
    create: (options: CredentialCreationOptions) => invoke("create", options),
    get: (options: CredentialRequestOptions) => invoke("get", options),
  } });
}
