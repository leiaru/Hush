import { test } from "node:test";
import assert from "node:assert/strict";
import { addConversation, createVault, openConversation, openTitle, renameConversation, unlockVault, verifyBackup } from "../src/crypto";
import { FORMAT, STORAGE_KEY, ITERATIONS, MAX_VAULT_BYTES, base64ToBytes, bytesToBase64, validateConversation, validateVault } from "../src/schema";
import type { Conversation } from "../src/schema";
import { createVaultStore } from "../src/store";
import { providerForUrl, SITE_MATCHES } from "../src/sites";
import { captureConversation, detectMode } from "../src/adapters";
import { readFile } from "node:fs/promises";
import { safeLink } from "../src/links";

const password = "otter fern moonstone paper lantern";
const body: Conversation = {
  version: 1, sourceUrl: "https://chatgpt.com/c/synthetic",
  messages: [{ role: "user", content: "private-secret-9283 🌲" }, { role: "assistant", content: "```ts\nconst value = 7;\n```" }],
};

test("exact HTTPS URL gate, including the legacy ChatGPT alias", () => {
  for (const url of ["https://chatgpt.com/", "https://chat.openai.com/c/x"]) assert.equal(providerForUrl(url), "chatgpt");
  assert.equal(providerForUrl("https://claude.ai/chat/x"), "claude");
  for (const url of ["http://chatgpt.com/", "https://chatgpt.com.evil.test/", "https://evil.test/?url=https://claude.ai", "https://openai.com/", "https://anthropic.com/", "https://sub.claude.ai/", "https://claude.ai:1234/", "https://user:pass@chatgpt.com/", "file:///chatgpt.com", "not a URL", "https://constructor/"]) assert.equal(providerForUrl(url), null, url);
});

test("unrelated URLs return before any DOM access", () => {
  const document = new Proxy({}, { get() { throw new Error("DOM was inspected"); } }) as Document;
  assert.equal(detectMode(document, "https://example.org/"), "unknown");
  assert.throws(() => captureConversation(document, "https://example.org/"), /not a supported/);
});

test("ChatGPT's explicit temporary URL is sufficient without any DOM inspection", () => {
  const document = new Proxy({}, { get() { throw new Error("URL detection must not depend on the page DOM"); } }) as Document;
  for (const host of ["chatgpt.com", "chat.openai.com"]) {
    for (const path of ["/", "/c/existing-conversation"]) {
      assert.equal(detectMode(document, `https://${host}${path}?temporary-chat=true`), "temporary");
    }
  }
  for (const url of ["https://example.test/?temporary-chat=true", "https://chatgpt.com.evil.test/?temporary-chat=true", "http://chatgpt.com/?temporary-chat=true"]) {
    assert.equal(detectMode(document, url), "unknown");
  }
});

test("lookalike, conflicting, false, and Claude URL flags are not positive ChatGPT evidence", () => {
  const document = { querySelectorAll() { return []; } } as unknown as Document;
  for (const query of ["", "?temporary-chat=false", "?temporary-chat=1", "?temporary-chat=TRUE", "?not-temporary-chat=true", "?next=temporary-chat%3Dtrue", "?temporary-chat=true&temporary-chat=false"]) {
    assert.equal(detectMode(document, `https://chatgpt.com/${query}`), "unknown", query);
  }
  assert.equal(detectMode(document, "https://claude.ai/?temporary-chat=true"), "unknown");
});

test("manifest permissions and network policy match the URL gate", async () => {
  const manifest = JSON.parse(await readFile(new URL("../public/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.name, "Hush");
  assert.equal(manifest.action.default_title, "Hush — save a chat locally");
  assert.deepEqual(manifest.host_permissions, SITE_MATCHES);
  assert.deepEqual(manifest.content_scripts[0].matches, SITE_MATCHES);
  assert.deepEqual(manifest.permissions, ["storage", "scripting", "unlimitedStorage"]);
  assert.equal(manifest.optional_permissions, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
  assert.equal(manifest.externally_connectable, undefined);
  assert.match(manifest.content_security_policy.extension_pages, /connect-src 'none'/);
  assert.doesNotMatch(manifest.content_security_policy.extension_pages, /unsafe-eval|unsafe-inline/);
});

test("round trip keeps titles and contents secret, and keys non-exportable", async () => {
  const { vault, key } = await createVault(password);
  assert.equal(key.extractable, false);
  assert.equal(vault.kdf.iterations, ITERATIONS);
  // The Hush rename must not alter v1 storage, AAD, or the encrypted key check.
  assert.equal(STORAGE_KEY, "quietVault");
  assert.equal(FORMAT, "quiet-vault");
  const legacyAad = JSON.stringify(["quiet-vault", 1, "key-check", "PBKDF2-SHA-256", 600_000, vault.kdf.salt]);
  const legacyCheck = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64ToBytes(vault.check.iv), additionalData: new TextEncoder().encode(legacyAad), tagLength: 128 }, key, base64ToBytes(vault.check.ciphertext));
  assert.equal(new TextDecoder().decode(legacyCheck), "Quiet Vault: key verification v1");
  await assert.rejects(crypto.subtle.exportKey("raw", key));
  const saved = await addConversation(vault, key, "  Searchable title  ", body);
  assert.equal(await openTitle(saved, key, saved.records[0]!), "Searchable title");
  assert.equal(saved.records[0]!.meta.provider, "chatgpt");
  const serialized = JSON.stringify(saved);
  assert.ok(!serialized.includes("Searchable title"));
  assert.ok(!serialized.includes("private-secret-9283"));
  assert.ok(!serialized.includes(password));
  assert.ok(!serialized.includes(body.sourceUrl));
  const unlocked = await unlockVault(saved, password);
  assert.deepEqual(await openConversation(saved, unlocked, saved.records[0]!), body);
});

test("fresh salt per vault and nonce per encryption; identical bodies differ", async () => {
  const first = await createVault(password);
  const second = await createVault(password);
  assert.notEqual(first.vault.kdf.salt, second.vault.kdf.salt);
  const saved = await addConversation(first.vault, first.key, "One", body);
  const twice = await addConversation(saved, first.key, "One", body);
  assert.notEqual(twice.records[0]!.sealed.iv, twice.records[1]!.sealed.iv);
  assert.notEqual(twice.records[0]!.sealed.ciphertext, twice.records[1]!.sealed.ciphertext);
  assert.notEqual(twice.check.iv, twice.records[0]!.sealed.iv);
});

test("wrong passphrase and modified ciphertext, nonce, or readable metadata fail authentication", async () => {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Visible title", body);
  await assert.rejects(unlockVault(saved, "a different passphrase"), /Could not unlock/);
  for (const mutate of [
    (copy: typeof saved) => { const title = copy.records[0]!.meta.title; assert.notEqual(typeof title, "string"); if (typeof title !== "string") title.ciphertext = (title.ciphertext[0] === "A" ? "B" : "A") + title.ciphertext.slice(1); },
    (copy: typeof saved) => { copy.records[0]!.meta.provider = "claude"; },
    (copy: typeof saved) => { copy.records[0]!.meta.messageCount = 99; },
    (copy: typeof saved) => { copy.records[0]!.meta.savedAt = "2020-01-01T00:00:00.000Z"; },
    (copy: typeof saved) => { const data = base64ToBytes(copy.records[0]!.sealed.ciphertext); data[0] = data[0]! ^ 1; copy.records[0]!.sealed.ciphertext = bytesToBase64(data); },
    (copy: typeof saved) => { const iv = base64ToBytes(copy.records[0]!.sealed.iv); iv[0] = iv[0]! ^ 1; copy.records[0]!.sealed.iv = bytesToBase64(iv); },
  ]) {
    const copy = structuredClone(saved); mutate(copy);
    await assert.rejects(openConversation(copy, key, copy.records[0]!), /Could not unlock/);
    await assert.rejects(verifyBackup(copy, password), /Could not unlock/);
  }
});

test("backup schema rejects unbounded KDF work, duplicate nonces, excess size, and plaintext fields", async () => {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Title", body);
  const iterationAttack = structuredClone(saved); (iterationAttack.kdf.iterations as number) = Number.MAX_SAFE_INTEGER;
  assert.throws(() => validateVault(iterationAttack));
  const reuse = structuredClone(saved); reuse.records[0]!.sealed.iv = reuse.check.iv;
  assert.throws(() => validateVault(reuse), /repeated/);
  assert.throws(() => validateVault({ ...saved, plaintext: "oops" }));
  assert.throws(() => validateVault({ ...saved, records: [{ ...saved.records[0], body }] }));
  assert.throws(() => validateVault({ ...saved, excessive: "x".repeat(MAX_VAULT_BYTES) }), /128 MiB/);
  await assert.rejects(createVault("short"), /12 characters/);
});

test("large snapshots round-trip without breaking base64 validation; over-limit bodies fail", async () => {
  const { vault, key } = await createVault(password);
  const large: Conversation = { ...body, messages: [{ role: "user", content: "x".repeat(900_000) }] };
  const saved = await addConversation(vault, key, "Large snapshot", large);
  assert.deepEqual(await openConversation(saved, key, saved.records[0]!), large);
  await assert.rejects(addConversation(vault, key, "Too large", { ...body, messages: [{ role: "user", content: "🌲".repeat(300_000) }] }), /1 MiB/);
});

test("versioned messages distinguish legacy literal text from new plain/Markdown content", () => {
  assert.deepEqual(validateConversation(body), body);
  const rich: Conversation = { version: 2, sourceUrl: body.sourceUrl, messages: [
    { role: "user", format: "plain", content: "**literal asterisks**" },
    { role: "assistant", format: "markdown", content: "## Heading\n\n**Formatted text**" },
  ] };
  assert.deepEqual(validateConversation(rich), rich);
  assert.throws(() => validateConversation({ ...rich, version: 3 }));
  assert.throws(() => validateConversation({ ...rich, messages: body.messages }));
  assert.throws(() => validateConversation({ ...body, messages: rich.messages }));
  assert.throws(() => validateConversation({ ...rich, messages: [{ role: "assistant", content: "<b>unsafe format</b>", format: "html" }] }));
  assert.throws(() => validateConversation({ ...rich, messages: [{ ...rich.messages[0], html: "extra field" }] }));
});

test("new formatted snapshots coexist with old records and mixed backups without rewriting ciphertext", async () => {
  const { vault, key } = await createVault(password);
  const legacy = await addConversation(vault, key, "Legacy", body);
  const original = JSON.stringify(legacy.records[0]);
  const rich: Conversation = { version: 2, sourceUrl: body.sourceUrl, messages: [
    { role: "user", format: "plain", content: "**not bold**\n  preserve spaces" },
    { role: "assistant", format: "markdown", content: "# Formatted secret\n\n```ts\nconst n = 7;\n```" },
  ] };
  const mixed = await addConversation(legacy, key, "Rich", rich);
  assert.equal(JSON.stringify(mixed.records[1]), original);
  assert.ok(!JSON.stringify(mixed).includes("Formatted secret"));
  const restored = validateVault(JSON.parse(JSON.stringify(mixed)));
  const restoredKey = await verifyBackup(restored, password);
  assert.deepEqual(await openConversation(restored, restoredKey, restored.records[0]!), rich);
  assert.deepEqual(await openConversation(restored, restoredKey, restored.records[1]!), body);
});

test("renaming reseals authenticated titles while preserving legacy/rich bodies, metadata, order, and other records", async () => {
  const { vault, key } = await createVault(password);
  const rich: Conversation = { version: 2, sourceUrl: body.sourceUrl, messages: [
    { role: "user", format: "plain", content: "**literal**\n  unchanged spaces" },
    { role: "assistant", format: "markdown", content: "## Unchanged heading\n\n```ts\n  const n = 7;\n```" },
  ] };
  let current = await addConversation(await addConversation(vault, key, "Old legacy title", body), key, "Old rich title", rich);
  const expectedBodies = [rich, body];
  for (let index = 0; index < current.records.length; index++) {
    const before = structuredClone(current);
    const target = before.records[index]!;
    const renamed = await renameConversation(current, key, target.meta.id, `  Broader theme ${index} 🌿  `);
    const record = renamed.records[index]!;
    assert.equal(await openTitle(renamed, key, record), `Broader theme ${index} 🌿`);
    assert.deepEqual({ ...record.meta, title: null }, { ...target.meta, title: null });
    assert.ok(!JSON.stringify(renamed).includes(`Broader theme ${index}`));
    assert.deepEqual(renamed.records.map(entry => entry.meta.id), before.records.map(entry => entry.meta.id));
    assert.deepEqual(renamed.records[1 - index], before.records[1 - index]);
    assert.deepEqual(renamed.kdf, before.kdf); assert.deepEqual(renamed.check, before.check);
    assert.notEqual(renamed.revision, before.revision);
    assert.notEqual(record.sealed.iv, target.sealed.iv);
    assert.notEqual(record.sealed.ciphertext, target.sealed.ciphertext);
    assert.deepEqual(await openConversation(renamed, key, record), expectedBodies[index]);
    await assert.rejects(openConversation(renamed, key, { meta: target.meta, sealed: record.sealed }), /Could not unlock/);
    assert.deepEqual(current, before); // Never mutate a vault that another operation may hold.
    assert.ok(!JSON.stringify(renamed).includes("Unchanged heading"));
    current = renamed;
  }
  const restored = validateVault(JSON.parse(JSON.stringify(current)));
  const restoredKey = await verifyBackup(restored, password);
  for (let index = 0; index < restored.records.length; index++) {
    assert.deepEqual(await openConversation(restored, restoredKey, restored.records[index]!), expectedBodies[index]);
  }
});

test("renaming rejects invalid titles, missing snapshots, wrong keys, and tampered metadata without altering the vault", async () => {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Original title", body);
  const before = structuredClone(saved);
  const id = saved.records[0]!.meta.id;
  for (const title of ["", "   ", "x".repeat(201)]) {
    await assert.rejects(renameConversation(saved, key, id, title), /title between 1 and 200/);
  }
  await assert.rejects(renameConversation(saved, key, crypto.randomUUID(), "New title"), /no longer exists/);
  const wrong = await createVault("a different long passphrase");
  await assert.rejects(renameConversation(saved, wrong.key, id, "New title"), /Could not unlock/);
  const tampered = structuredClone(saved); const encryptedTitle = tampered.records[0]!.meta.title;
  assert.notEqual(typeof encryptedTitle, "string");
  if (typeof encryptedTitle !== "string") encryptedTitle.ciphertext = (encryptedTitle.ciphertext[0] === "A" ? "B" : "A") + encryptedTitle.ciphertext.slice(1);
  await assert.rejects(renameConversation(tampered, key, id, "New title"), /Could not unlock/);
  assert.deepEqual(saved, before);
  assert.deepEqual(await openConversation(saved, key, saved.records[0]!), body);
});

test("links reject executable/resource schemes and credentials at capture and render boundaries", () => {
  assert.equal(safeLink("https://example.test/docs"), "https://example.test/docs");
  assert.equal(safeLink("/docs", "https://chatgpt.com/"), "https://chatgpt.com/docs");
  assert.equal(safeLink("mailto:hello@example.test"), "mailto:hello@example.test");
  for (const value of ["javascript:alert(1)", "data:text/html,hello", "file:///etc/passwd", "vbscript:alert(1)", "https://user:secret@example.test/", "not a URL"]) assert.equal(safeLink(value), null);
});

test("storage serializes concurrent writes and rejects stale revisions", async () => {
  const { vault } = await createVault(password);
  let value: unknown = null;
  const store = createVaultStore({ async read() { return value; }, async write(next) { value = structuredClone(next); } });
  await store.commit(vault, null);
  const a = { ...vault, revision: crypto.randomUUID() };
  const b = { ...vault, revision: crypto.randomUUID() };
  const results = await Promise.allSettled([store.commit(a, vault.revision), store.commit(b, vault.revision)]);
  assert.deepEqual(results.map(result => result.status), ["fulfilled", "rejected"]);
  assert.equal((await store.read())!.revision, a.revision);
  await assert.rejects(store.commit({ ...a, plaintext: "never persist" }, a.revision));
  assert.equal((await store.read())!.revision, a.revision);
});
