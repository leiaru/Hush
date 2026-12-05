import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createAuthStorage } from "../src/auth-storage";
import { createVaultStore } from "../src/store";
import { AUTH_HEADER_KEY, STORAGE_KEY, authHeader, validateVault, base64ToBytes, bytesToBase64 } from "../src/schema";
import { createVault, addConversation, openTitles, openConversation, unlockVault } from "../src/crypto";

const password = "synthetic latency test password";
test("old-layout bootstrap projects only the header; subsequent auth never reads records", async () => {
  const { vault } = await createVault(password);
  const old = { ...vault, get records(): never { throw new Error("records touched before authentication"); } };
  const data: Record<string, unknown> = { [STORAGE_KEY]: old };
  const reads: string[][] = [];
  const storage = createAuthStorage({
    async get(keys) { reads.push(keys); return Object.fromEntries(keys.filter(k => k in data).map(k => [k, data[k]])); },
    async set(value) { Object.assign(data, value); },
  });
  const store = createVaultStore(storage);
  assert.deepEqual(await store.header(), authHeader(vault));
  assert.equal(reads.filter(keys => keys.includes(STORAGE_KEY)).length, 1);
  reads.length = 0;
  const header = (await store.header())!;
  await unlockVault(header, password);
  assert.deepEqual(reads, [[AUTH_HEADER_KEY]]);
  assert.equal("records" in header, false);
  const noncanonical = structuredClone(header);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const salt = noncanonical.kdf.salt;
  noncanonical.kdf.salt = salt.slice(0, -2) + alphabet[alphabet.indexOf(salt.at(-2)!) + 1] + "=";
  assert.throws(() => authHeader(noncanonical));
});

test("header bootstrap and replacement commits serialize, with atomic header/body writes", async () => {
  const { vault } = await createVault(password);
  const next = { ...vault, revision: crypto.randomUUID() };
  const data: Record<string, unknown> = { [STORAGE_KEY]: vault };
  const writes: Record<string, unknown>[] = [];
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const storage = createAuthStorage({
    async get(keys) { if (keys.includes(AUTH_HEADER_KEY)) await wait; return Object.fromEntries(keys.filter(k => k in data).map(k => [k, data[k]])); },
    async set(value) { writes.push(value); Object.assign(data, value); },
  });
  const store = createVaultStore(storage);
  const boot = store.header(), commit = store.commit(next, vault.revision);
  release(); await boot; await commit;
  assert.deepEqual(data[AUTH_HEADER_KEY], authHeader(next));
  assert.deepEqual(Object.keys(writes.at(-1)!).sort(), [AUTH_HEADER_KEY, STORAGE_KEY].sort());
  await assert.rejects(store.commit({ ...vault, revision: crypto.randomUUID() }, vault.revision), /changed/);
});

test("large encrypted payload: auth cost independent of bodies; validation reused only for immutable snapshots", async t => {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Synthetic title", {
    version: 1, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "user", content: "on-demand body" }],
  });
  // Synthetic 32 MiB image-sized ciphertext, not an actual user image. Deliberately
  // invalid GCM body: title browsing must not try decrypting/authenticating it.
  const large = structuredClone(saved);
  large.records[0]!.sealed.ciphertext = Buffer.alloc(32 * 1024 * 1024).toString("base64");
  const start = performance.now();
  for (let i = 0; i < 1000; i++) authHeader(large);
  const headerMs = performance.now() - start;
  // Reproduce the old validation's dominant allocation/round-trip work once
  // for a same-machine comparison (not an OS biometric benchmark).
  const baselineStart = performance.now();
  new TextEncoder().encode(JSON.stringify(large));
  assert.equal(bytesToBase64(base64ToBytes(large.records[0]!.sealed.ciphertext)), large.records[0]!.sealed.ciphertext);
  const oldSerializationAndRoundtripMs = performance.now() - baselineStart;
  const beginValidation = performance.now();
  const checked = validateVault(large);
  const validationMs = performance.now() - beginValidation;
  const cached = performance.now();
  for (let i = 0; i < 1000; i++) assert.equal(validateVault(checked), checked);
  const reuseMs = performance.now() - cached;
  assert.ok(Object.isFrozen(checked.records[0]!.meta));
  assert.throws(() => { checked.records[0]!.sealed.iv = "tamper"; }, TypeError);
  assert.deepEqual(await openTitles(checked, key), new Map([[checked.records[0]!.meta.id, "Synthetic title"]]));
  await assert.rejects(openConversation(checked, key, checked.records[0]!), /Could not unlock/);
  const duplicate = structuredClone(checked); duplicate.records[0]!.sealed.iv = duplicate.check.iv;
  assert.throws(() => validateVault(duplicate), /repeated encryption nonces/);
  // Structural assertion, not a flaky wall-clock threshold: even poisoned
  // getters prove 1,000 header operations never inspect body bytes.
  const poisoned = { ...large, get records(): never { throw new Error("body access"); } };
  for (let i = 0; i < 1000; i++) authHeader(poisoned);
  t.diagnostic(JSON.stringify({ encryptedBytes: 32 * 1024 * 1024, header1000Ms: headerMs, validateOnceMs: validationMs, oldSerializationAndRoundtripMs, reuse1000Ms: reuseMs }));
});
