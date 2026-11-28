import test from "node:test";
import assert from "node:assert/strict";
import { addConversation, createVault, migrateVault, openConversation, openTitle, openTitles,
  prepareTouchIdKey, sealPasskeyEnrollment, unlockWithPasskey, unlockVault, vaultIdentity, verifyBackup } from "../src/crypto";
import { MAX_VAULT_BYTES, bytesToBase64, validateVault } from "../src/schema";
import type { Conversation, Sealed } from "../src/schema";
import { createVaultStore } from "../src/store";
import { createLegacyVault } from "./helpers/legacy-vault";
import { syntheticImage } from "./helpers/images";

const password = "synthetic title encryption recovery phrase";
const body: Conversation = { version: 1, sourceUrl: "https://chatgpt.com/c/synthetic",
  messages: [{ role: "user", content: "Synthetic private body" }] };
const flip = (value: string) => (value[0] === "A" ? "B" : "A") + value.slice(1);

test("titles use separate randomized envelopes and round-trip Unicode and escaped characters", async () => {
  const { vault, key } = await createVault(password);
  assert.equal(vault.version, 2);
  const title = 'Synthetic 🌲 "title"\n\u0000\ud800';
  const first = await addConversation(vault, key, title, body);
  const next = await addConversation(first, key, title, body);
  assert.equal(await openTitle(next, key, next.records[0]!), title);
  assert.equal(await openTitle(next, key, next.records[1]!), title);
  assert.equal((await openTitles(next, key)).size, 2);
  assert.notDeepEqual(next.records[0]!.meta.title, next.records[1]!.meta.title);
  assert.ok(!JSON.stringify(next).includes("Synthetic 🌲"));
  assert.ok(!JSON.stringify(next).includes(body.messages[0]!.content));
  assert.ok(next.records.every(record => typeof record.meta.title === "object"));
});

test("schema rejects plaintext V2 titles, version confusion, extra fields and reused title nonces", async () => {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Synthetic private heading", body);
  const record = saved.records[0]!;
  for (const title of ["plaintext", { ...record.meta.title as Sealed, plaintext: "forbidden" },
    { ...record.meta.title as Sealed, iv: saved.check.iv },
    { ...record.meta.title as Sealed, iv: record.sealed.iv },
    { ...record.meta.title as Sealed, ciphertext: bytesToBase64(new Uint8Array(1300)) }]) {
    assert.throws(() => validateVault({ ...saved, records: [{ ...record, meta: { ...record.meta, title } }] }));
  }
  assert.throws(() => validateVault({ ...saved, version: 1 }));
  const legacy = await createLegacyVault(password, [{ title: "Old title", body }]);
  assert.throws(() => validateVault({ ...legacy.vault, version: 2 }));
  await assert.rejects(addConversation(legacy.vault, legacy.key, "New", body), /upgrade/);
});

test("title authentication binds record identity, metadata, vault salt and body nonce", async () => {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(await addConversation(vault, key, "First", body), key, "Second", body);
  for (const mutate of [
    (record: typeof saved.records[number]) => { record.meta.title = saved.records[1]!.meta.title; },
    (record: typeof saved.records[number]) => { (record.meta.title as Sealed).ciphertext = flip((record.meta.title as Sealed).ciphertext); },
    (record: typeof saved.records[number]) => { (record.meta.title as Sealed).iv = flip((record.meta.title as Sealed).iv); },
    (record: typeof saved.records[number]) => { record.meta.id = crypto.randomUUID(); },
    (record: typeof saved.records[number]) => { record.meta.provider = "claude"; },
    (record: typeof saved.records[number]) => { record.meta.savedAt = "2025-01-01T00:00:00.000Z"; },
    (record: typeof saved.records[number]) => { record.meta.messageCount++; },
    (record: typeof saved.records[number]) => { record.sealed.iv = flip(record.sealed.iv); },
  ]) {
    const altered = structuredClone(saved.records[0]!); mutate(altered);
    await assert.rejects(openTitle(saved, key, altered));
    await assert.rejects(openConversation(saved, key, altered));
  }
  const other = (await createVault(password)).vault;
  await assert.rejects(openTitle(other, key, saved.records[0]!));
});

test("title browsing decrypts only title envelopes, not message or image bodies", async t => {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Image title", { version: 3, sourceUrl: "https://gemini.google.com/app",
    messages: [{ role: "user", content: "", format: "plain", attachments: [syntheticImage(32, 32)] }] });
  const original = crypto.subtle.decrypt.bind(crypto.subtle), domains: string[] = [];
  t.mock.method(crypto.subtle, "decrypt", async (...args: Parameters<SubtleCrypto["decrypt"]>) => {
    const aad = (args[0] as AesGcmParams).additionalData;
    domains.push(JSON.parse(new TextDecoder().decode(aad))[2]);
    return original(...args);
  });
  assert.equal((await openTitles(saved, key)).get(saved.records[0]!.meta.id), "Image title");
  assert.deepEqual(domains, ["title"]);
});

test("legacy migration preserves bodies, IDs, key check, passphrase and passkey enrollment", async () => {
  const rich: Conversation = { ...body, version: 2, messages: [{ role: "assistant", format: "markdown", content: "**Synthetic**" }] };
  const image: Conversation = { version: 3, sourceUrl: "https://gemini.google.com/app",
    messages: [{ role: "user", content: "", format: "plain", attachments: [syntheticImage(16, 16)] }] };
  const entries = [body, rich, image].map((body, index) => ({ title: `Legacy secret ${index}`, body }));
  const { vault, key } = await createLegacyVault(password, entries), before = structuredClone(vault);
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const binding = { version: 1 as const, method: "webauthn-prf" as const, vaultId: await vaultIdentity(vault),
    enrollmentId: crypto.randomUUID(), origin: `chrome-extension://${"a".repeat(32)}`,
    credentialId: bytesToBase64(new Uint8Array(32).fill(1)), publicKey: bytesToBase64(new Uint8Array(91).fill(2)),
    salt: bytesToBase64(new Uint8Array(32).fill(3)), userId: bytesToBase64(new Uint8Array(32).fill(4)) };
  const enrollment = await sealPasskeyEnrollment(vault, await prepareTouchIdKey(vault, password), secret, binding);
  const next = await migrateVault(vault, key);
  assert.equal(next.version, 2); assert.notEqual(next.revision, vault.revision);
  assert.deepEqual(vault, before); assert.deepEqual(next.check, vault.check); assert.deepEqual(next.kdf, vault.kdf);
  assert.equal(await vaultIdentity(next), binding.vaultId);
  assert.ok(!JSON.stringify(next).includes("Legacy secret"));
  const recovered = await unlockWithPasskey(next, enrollment, secret);
  for (const [index, record] of next.records.entries()) {
    assert.deepEqual(record.sealed, vault.records[index]!.sealed);
    assert.deepEqual({ ...record.meta, title: null }, { ...vault.records[index]!.meta, title: null });
    assert.equal(await openTitle(next, recovered, record), entries[index]!.title);
    assert.deepEqual(await openConversation(next, recovered, record), entries[index]!.body);
  }
  await verifyBackup(next, password); await verifyBackup(vault, password);
  assert.deepEqual(await migrateVault(next, await unlockVault(next, password)), next);
  secret.fill(0);
});

test("legacy title reads authenticate the body and failed migrations cannot mutate the original", async () => {
  const { vault, key } = await createLegacyVault(password, [{ title: "Legacy title", body }]);
  assert.equal(await openTitle(vault, key, vault.records[0]!), "Legacy title");
  const altered = structuredClone(vault); altered.records[0]!.meta.title = "Forged title";
  await assert.rejects(openTitle(altered, key, altered.records[0]!));
  await assert.rejects(migrateVault(altered, key));
  assert.equal(altered.version, 1); assert.equal(altered.records[0]!.meta.title, "Forged title");
  const wrong = await createVault(password);
  await assert.rejects(migrateVault({ ...vault, records: [] }, wrong.key));
  await assert.rejects(migrateVault(vault, key, () => false), /cancelled/);
});

test("migration errors never expose decrypted malformed JSON fragments", async () => {
  const { vault, key } = await createLegacyVault(password, [{ title: "Legacy title", body }]);
  const record = vault.records[0]!, encoder = new TextEncoder();
  const aad = JSON.stringify(["quiet-vault", 1, "conversation", vault.kdf.salt, record.meta.id,
    record.meta.title, record.meta.provider, record.meta.savedAt, record.meta.messageCount]);
  const iv = crypto.getRandomValues(new Uint8Array(12)), privateText = "PRIVATE-SYNTHETIC-MALFORMED-BODY";
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(aad), tagLength: 128 }, key, encoder.encode(privateText));
  record.sealed = { iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)) };
  await assert.rejects(migrateVault(vault, key), error => error instanceof Error && /Could not unlock/.test(error.message) && !error.message.includes(privateText));
});

test("cancellation after title encryption or decryption discards late results", async t => {
  const { vault, key } = await createLegacyVault(password, [{ title: "Legacy title", body }]);
  const migrated = await migrateVault(vault, key), before = structuredClone(vault);
  let valid = true;
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "encrypt", async (...args: Parameters<SubtleCrypto["encrypt"]>) => {
    const result = await encrypt(...args); valid = false; return result;
  });
  await assert.rejects(migrateVault(vault, key, () => valid), /cancelled/);
  assert.deepEqual(vault, before);
  t.mock.restoreAll(); valid = true;
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  t.mock.method(crypto.subtle, "decrypt", async (...args: Parameters<SubtleCrypto["decrypt"]>) => {
    const result = await decrypt(...args); valid = false; return result;
  });
  await assert.rejects(openTitles(migrated, key, () => valid), /cancelled/);
});

test("migration commits atomically and cannot overwrite a concurrent vault revision", async () => {
  const { vault, key } = await createLegacyVault(password, [{ title: "Legacy title", body }]);
  let stored = structuredClone(vault), writes = 0;
  const store = createVaultStore({ read: async () => stored, write: async value => { writes++; stored = value; } });
  const migrated = await migrateVault(vault, key);
  await store.commit({ ...vault, revision: crypto.randomUUID() }, vault.revision);
  const latest = structuredClone(stored);
  await assert.rejects(store.commit(migrated, vault.revision), /changed/);
  assert.deepEqual(stored, latest); assert.equal(writes, 1);
  await assert.rejects(store.commit(migrated, latest.revision, () => false), /cancelled/);
  assert.deepEqual(stored, latest);
  await store.commit(migrated, latest.revision);
  assert.equal(stored.version, 2); assert.ok(!JSON.stringify(stored).includes("Legacy title"));
  await assert.rejects(store.commit({ ...vault, revision: crypto.randomUUID() }, stored.revision), /older plaintext-title format/);
  assert.equal(stored.version, 2);
});

test("title-envelope growth over the vault capacity fails without mutating a full legacy vault", async () => {
  const small: Conversation = { ...body, messages: [{ role: "user", content: "x" }] };
  const sample = await createLegacyVault(password, [{ title: "Capacity title", body: small }]);
  const baseBytes = Buffer.byteLength(JSON.stringify({ ...sample.vault, records: [] }));
  const recordBytes = Buffer.byteLength(JSON.stringify(sample.vault.records[0]));
  // Each 900,000 extra ASCII bytes adds exactly 1,200,000 base64 bytes.
  const projected = baseBytes + 112 * recordBytes + 111 + 111 * 1_200_000;
  const extra = Math.floor((MAX_VAULT_BYTES - projected - 32) * 3 / 4);
  assert.ok(extra > 0 && extra < 900_000);
  const large: Conversation = { ...small, messages: [{ role: "user", content: "x".repeat(900_001) }] };
  const entries = Array.from({ length: 111 }, () => ({ title: "Capacity title", body: large }));
  entries.push({ title: "Capacity title", body: { ...small, messages: [{ role: "user", content: "x".repeat(extra + 1) }] } });
  const { vault, key } = await createLegacyVault(password, entries);
  const bytes = Buffer.byteLength(JSON.stringify(vault)), last = structuredClone(vault.records.at(-1)!);
  assert.ok(bytes <= MAX_VAULT_BYTES && bytes > MAX_VAULT_BYTES - 40);
  await assert.rejects(migrateVault(vault, key), /128 MiB/);
  assert.equal(vault.version, 1);
  assert.ok(vault.records.every(record => record.meta.title === "Capacity title"));
  assert.deepEqual(vault.records.at(-1), last);
  assert.equal(Buffer.byteLength(JSON.stringify(vault)), bytes);
});
