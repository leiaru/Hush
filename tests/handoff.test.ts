import test from "node:test";
import assert from "node:assert/strict";
import { createVault } from "../src/crypto";
import { openViewState, sealViewState, validateHandoff } from "../src/handoff";
import type { ViewState } from "../src/handoff";
import { MAX_SNAPSHOT_BYTES } from "../src/schema";

const password = "otter fern moonstone paper lantern";
const state = (): ViewState => ({
  pending: { version: 2, sourceUrl: "https://chatgpt.com/c/synthetic", provider: "chatgpt", mode: "temporary", suggestedTitle: "Captured title", messages: [{ role: "user", format: "plain", content: "private handoff text" }] },
  title: "Unsaved private title", manualConfirmed: false, coverage: "scanned", selectedId: null, search: "private query", renameTitle: null,
});

test("view handoff encrypts the unsaved state without exporting keys or changing the vault", async () => {
  const { vault, key } = await createVault(password); const before = structuredClone(vault);
  const token = crypto.randomUUID(); const envelope = await sealViewState(key, vault.kdf.salt, token, state());
  const encoded = JSON.stringify(envelope);
  for (const text of ["private handoff text", "Unsaved private title", "private query", password]) assert.ok(!encoded.includes(text));
  assert.deepEqual(await openViewState(key, vault.kdf.salt, envelope), state());
  assert.deepEqual(vault, before); assert.equal(key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("raw", key));
  const another = await sealViewState(key, vault.kdf.salt, token, state());
  assert.notEqual(envelope.iv, another.iv); assert.notEqual(envelope.ciphertext, another.ciphertext);
});
test("handoffs authenticate the destination token, vault salt, ciphertext and key", async () => {
  const first = await createVault(password); const second = await createVault(password);
  const envelope = await sealViewState(first.key, first.vault.kdf.salt, crypto.randomUUID(), state());
  await assert.rejects(openViewState(second.key, first.vault.kdf.salt, envelope), /Could not restore/);
  await assert.rejects(openViewState(first.key, second.vault.kdf.salt, envelope), /different vault/);
  await assert.rejects(openViewState(first.key, first.vault.kdf.salt, { ...envelope, token: crypto.randomUUID() }), /Could not restore/);
  await assert.rejects(openViewState(first.key, first.vault.kdf.salt, { ...envelope, ciphertext: (envelope.ciphertext[0] === "A" ? "B" : "A") + envelope.ciphertext.slice(1) }), /Could not restore/);
  assert.throws(() => validateHandoff(envelope, crypto.randomUUID(), first.vault.kdf.salt), /different vault/);
});
test("handoffs reject oversized or unsupported state and envelopes", async () => {
  const { vault, key } = await createVault(password); const token = crypto.randomUUID();
  await assert.rejects(sealViewState(key, vault.kdf.salt, token, { ...state(), search: "x".repeat(2001) }), /search query/);
  await assert.rejects(sealViewState(key, vault.kdf.salt, token, { ...state(), pending: { ...state().pending!, mode: "invalid" as "temporary" } }));
  const envelope = await sealViewState(key, vault.kdf.salt, token, state());
  assert.throws(() => validateHandoff({ ...envelope, ciphertext: "A".repeat(Math.ceil((MAX_SNAPSHOT_BYTES + 16_384 + 16) / 3) * 4 + 4) }, token, vault.kdf.salt));
  assert.throws(() => validateHandoff({ ...envelope, iv: "bad" }, token, vault.kdf.salt));
});
