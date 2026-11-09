import test from "node:test";
import assert from "node:assert/strict";
import { createPasskey, getPasskeySecret } from "../src/passkey";
import { createVault, prepareTouchIdKey, sealPasskeyEnrollment, unlockWithPasskey, vaultIdentity, unlockVault } from "../src/crypto";
import { validatePasskeyEnrollment, PASSKEY_KEY, TOUCH_ID_KEY } from "../src/settings";
import { createPreferenceStore } from "../src/preference-store";
import { installFakePasskeys } from "./helpers/passkey";

Object.defineProperties(globalThis, {
  window: { value: globalThis, configurable: true }, top: { value: globalThis, configurable: true },
  location: { value: { protocol: "chrome-extension:", hostname: "a".repeat(32) }, configurable: true },
  PublicKeyCredential: { value: class {}, configurable: true },
});
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
const password = "synthetic browser passkey recovery phrase";
const signal = () => new AbortController().signal;
async function create() { return createPasskey("a".repeat(64), crypto.randomUUID(), signal()); }
async function setup() {
  await installFakePasskeys(jwk);
  const { vault } = await createVault(password);
  const created = await createPasskey(await vaultIdentity(vault), crypto.randomUUID(), signal());
  const item = await sealPasskeyEnrollment(vault, await prepareTouchIdKey(vault, password), created.secret!, created.binding);
  return { vault, item, secret: created.secret! };
}

test("browser passkeys require platform verification and PRF, isolate the extension RP, and verify real assertion signatures", async () => {
  await installFakePasskeys(jwk);
  assert.equal(window.fakePasskey.requests.length, 0);
  const created = await create();
  const recovered = await getPasskeySecret(created.binding, signal());
  assert.deepEqual(recovered, created.secret);
  const [registration, assertion] = window.fakePasskey.requests;
  const options = registration!.options as PublicKeyCredentialCreationOptions;
  assert.deepEqual(options.authenticatorSelection, { authenticatorAttachment: "platform", residentKey: "required", userVerification: "required" });
  assert.equal(options.rp.id, undefined); assert.equal(options.attestation, "none");
  const get = assertion!.options as PublicKeyCredentialRequestOptions;
  assert.equal(get.rpId, undefined); assert.equal(get.userVerification, "required");
  assert.deepEqual(get.allowCredentials![0]!.transports, ["internal"]);
  assert.notDeepEqual(options.challenge, get.challenge);
  assert.ok(window.fakePasskey.outputs.every(bytes => bytes.every(byte => byte === 0)));
  recovered.fill(0); created.secret!.fill(0);
});
test("a provider may return PRF only on assertions, but a successful creation alone never yields a key", async () => {
  await installFakePasskeys(jwk); window.fakePasskey.mode = "get_only";
  const created = await create(); assert.equal(created.secret, undefined);
  const first = await getPasskeySecret(created.binding, signal()), second = await getPasskeySecret(created.binding, signal());
  assert.deepEqual(first, second); first.fill(0); second.fill(0);
});
for (const mode of ["no_prf", "short_prf", "wrong_origin", "wrong_challenge", "wrong_rp", "cross_origin", "no_uv", "external"]) {
  test(`passkey registration rejects ${mode} instead of accepting ordinary sign-in`, async () => {
    await installFakePasskeys(jwk); window.fakePasskey.mode = mode;
    await assert.rejects(create()); assert.equal(window.fakePasskey.requests.length, 1);
  });
}
for (const mode of ["no_prf", "short_prf", "wrong_origin", "wrong_challenge", "wrong_rp", "cross_origin", "no_uv", "external", "wrong_id", "wrong_user", "bad_signature"]) {
  test(`passkey unlock rejects ${mode} before returning a wrapping secret`, async () => {
    await installFakePasskeys(jwk); const created = await create(); created.secret!.fill(0);
    window.fakePasskey.mode = mode;
    await assert.rejects(getPasskeySecret(created.binding, signal()));
  });
}
test("a credential bound to another extension origin is rejected before asking the provider", async () => {
  await installFakePasskeys(jwk); const created = await create(); created.secret!.fill(0);
  await assert.rejects(getPasskeySecret({ ...created.binding, origin: `chrome-extension://${"b".repeat(32)}` }, signal()), /another Hush/);
  assert.equal(window.fakePasskey.requests.length, 1);
});
test("cancellation rejects immediately and late provider secrets are erased", async () => {
  await installFakePasskeys(jwk); const created = await create(); created.secret!.fill(0);
  const controller = new AbortController(); window.fakePasskey.mode = "hold";
  const pending = getPasskeySecret(created.binding, controller.signal);
  assert.ok(window.fakePasskey.release); controller.abort();
  await assert.rejects(pending, /cancelled/);
  window.fakePasskey.mode = "ok"; await window.fakePasskey.release();
  assert.ok(window.fakePasskey.outputs.every(bytes => bytes.every(byte => byte === 0)));
  const before = window.fakePasskey.requests.length;
  await assert.rejects(getPasskeySecret(created.binding, controller.signal), /cancelled/);
  assert.equal(window.fakePasskey.requests.length, before);
});
test("browser wrapping preserves the vault and passphrase, binds all metadata, and restores only non-exportable keys", async () => {
  const { vault, item, secret } = await setup(), before = structuredClone(vault);
  const key = await unlockWithPasskey(vault, item, secret);
  assert.equal(key.extractable, false); await assert.rejects(crypto.subtle.exportKey("raw", key));
  assert.equal((await unlockVault(vault, password)).extractable, false);
  assert.deepEqual(vault, before); assert.ok(!JSON.stringify(vault).includes(item.ciphertext));
  assert.ok(!JSON.stringify(item).includes(password)); assert.ok(!JSON.stringify(item).includes(Buffer.from(secret).toString("base64")));
  for (const field of ["credentialId", "publicKey", "salt", "userId", "iv", "ciphertext"] as const) {
    const value = item[field]; const changed = (value[0] === "A" ? "B" : "A") + value.slice(1);
    await assert.rejects(unlockWithPasskey(vault, { ...item, [field]: changed }, secret));
  }
  await assert.rejects(unlockWithPasskey(vault, { ...item, enrollmentId: crypto.randomUUID() }, secret));
  await assert.rejects(unlockWithPasskey(vault, { ...item, origin: `chrome-extension://${"b".repeat(32)}` }, secret));
  await assert.rejects(unlockWithPasskey(vault, item, new Uint8Array(32).fill(8)));
  const other = (await createVault(password)).vault;
  await assert.rejects(unlockWithPasskey(other, item, secret));
  await assert.rejects(unlockWithPasskey({ ...vault, check: other.check }, item, secret));
  assert.throws(() => validatePasskeyEnrollment({ ...item, secret: "forbidden" })); secret.fill(0);
});
test("passkey preference CAS checks vault and encrypted key-check without rewriting data, duration or legacy native setup", async () => {
  const { vault, item, secret } = await setup(); secret.fill(0);
  let values: Record<string, unknown> = { hushSettings: { version: 1, sessionMinutes: 60 }, [TOUCH_ID_KEY]: { legacy: "untouched" } };
  const store = createPreferenceStore({ read: async () => values, write: async value => { values = { ...values, ...value }; }, vault: async () => vault });
  assert.equal((await store.read()).enrollment, null); assert.equal((await store.read()).settings.sessionMinutes, 60);
  await assert.rejects(store.enrollment(item, null, item.vaultId, { ...vault.check, iv: "bad" }), /vault changed/);
  await store.enrollment(item, null, item.vaultId, vault.check);
  await assert.rejects(store.enrollment(item, null, item.vaultId, vault.check), /changed/);
  await store.duration(5); assert.deepEqual(values[PASSKEY_KEY], item);
  await assert.rejects(store.enrollment(null, item.enrollmentId, "0".repeat(64), vault.check), /vault changed/);
  await store.enrollment(null, item.enrollmentId, item.vaultId, vault.check);
  assert.equal((await store.read()).enrollment, null); assert.deepEqual(values[TOUCH_ID_KEY], { legacy: "untouched" });
  values[PASSKEY_KEY] = { corrupt: true };
  await assert.rejects(store.read());
  await store.enrollment(item, null, item.vaultId, vault.check); assert.deepEqual((await store.read()).enrollment, item);
});
