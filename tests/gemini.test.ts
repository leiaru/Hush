import test from "node:test";
import assert from "node:assert/strict";
import { providerForUrl, providerName } from "../src/sites";
import { addConversation, createVault, openConversation, renameConversation, verifyBackup } from "../src/crypto";
import { validateConversation, validateVault } from "../src/schema";
import { openViewState, sealViewState } from "../src/handoff";

const password = "synthetic gemini test passphrase only";
const body = () => validateConversation({ version: 2, sourceUrl: "https://gemini.google.com/app", messages: [
  { role: "user", format: "plain", content: "**literal Gemini prompt**" },
  { role: "assistant", format: "markdown", content: "## Synthetic answer\n\n```python\n    return True\n```" },
] });

test("Gemini is gated to its exact HTTPS origin, without broad Google access", () => {
  assert.equal(providerForUrl("https://gemini.google.com/app"), "gemini");
  assert.equal(providerName(providerForUrl("https://gemini.google.com/app")!), "Gemini");
  for (const url of ["http://gemini.google.com/app", "https://gemini.google.com.attacker.test/app", "https://evil.gemini.google.com/app", "https://gemini.google.com:444/app", "https://user:password@gemini.google.com/app", "https://google.com/app", "https://bard.google.com/app"]) assert.equal(providerForUrl(url), null);
});

test("Gemini joins mixed encrypted backups without rewriting existing records or changing keys", async () => {
  const { key, vault: empty } = await createVault(password);
  const old = await addConversation(empty, key, "Older ChatGPT", { version: 1, sourceUrl: "https://chatgpt.com/c/old", messages: [{ role: "user", content: "legacy literal text" }] });
  const withClaude = await addConversation(old, key, "Older Claude", { version: 1, sourceUrl: "https://claude.ai/chat/old", messages: [{ role: "assistant", content: "legacy Claude text" }] });
  const before = structuredClone(withClaude);
  const vault = await addConversation(withClaude, key, "Gemini title", body());
  assert.deepEqual(vault.records.slice(1), before.records);
  assert.deepEqual(vault.kdf, before.kdf); assert.deepEqual(vault.check, before.check);
  assert.equal(vault.records[0]!.meta.provider, "gemini");
  const restored = validateVault(JSON.parse(JSON.stringify(vault)));
  const restoredKey = await verifyBackup(restored, password);
  assert.deepEqual(await openConversation(restored, restoredKey, restored.records[0]!), body());
  assert.equal((await openConversation(restored, restoredKey, restored.records[2]!)).version, 1);
  assert.equal(key.extractable, false);
});

test("Gemini titles/provider remain authenticated and rename preserves the body", async () => {
  const { key, vault: empty } = await createVault(password);
  const vault = await addConversation(empty, key, "Original title", body());
  const record = vault.records[0]!;
  const renamed = await renameConversation(vault, key, record.meta.id, "Renamed Gemini");
  assert.deepEqual(await openConversation(renamed, key, renamed.records[0]!), body());
  assert.notEqual(renamed.records[0]!.sealed.iv, record.sealed.iv);
  const tampered = structuredClone(vault); tampered.records[0]!.meta.provider = "chatgpt";
  await assert.rejects(verifyBackup(tampered, password));
  assert.throws(() => validateVault({ ...vault, records: [{ ...record, meta: { ...record.meta, provider: "google" } }] }));
});

test("Gemini draft handoff stays encrypted and validates the provider against its URL", async () => {
  const { key, vault } = await createVault(password);
  const state = { pending: { ...body(), provider: "gemini" as const, mode: "temporary" as const, suggestedTitle: "Synthetic Gemini" }, title: "Unsaved Gemini", manualConfirmed: false, coverage: "loaded" as const, selectedId: null, search: "", renameTitle: null };
  const envelope = await sealViewState(key, vault.kdf.salt, crypto.randomUUID(), state);
  assert.ok(!JSON.stringify(envelope).includes("literal Gemini prompt"));
  assert.deepEqual(await openViewState(key, vault.kdf.salt, envelope), state);
  await assert.rejects(sealViewState(key, vault.kdf.salt, crypto.randomUUID(), { ...state, pending: { ...state.pending, provider: "chatgpt" } }));
});
