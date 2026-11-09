import test from "node:test";
import assert from "node:assert/strict";
import { createVault, addConversation, prepareTouchIdKey, sealTouchIdEnrollment, unlockWithTouchId, openConversation, vaultIdentity, unlockVault } from "../src/crypto";
// Legacy native-envelope/transport tests remain as historical compatibility checks.
import { validateEnrollment } from "../src/settings";
import { nativeRequest } from "../src/native";

const password = "synthetic protected companion wrapping test";
const secret = () => crypto.getRandomValues(new Uint8Array(32));
async function setup() {
  const { vault, key } = await createVault(password);
  const wrapping = secret(); const enrollmentId = crypto.randomUUID();
  const enrollment = await sealTouchIdEnrollment(vault, await prepareTouchIdKey(vault, password), wrapping, enrollmentId);
  return { vault, key, wrapping, enrollment };
}
test("Touch ID wraps only a reauthenticated key and restores a non-exportable session key", async () => {
  const { vault, key, wrapping, enrollment } = await setup();
  const before = structuredClone(vault);
  assert.equal(key.extractable, false);
  await assert.rejects(prepareTouchIdKey(vault, "incorrect passphrase"));
  const unlocked = await unlockWithTouchId(vault, enrollment, wrapping);
  assert.equal(unlocked.extractable, false); await assert.rejects(crypto.subtle.exportKey("raw", unlocked));
  const saved = await addConversation(vault, unlocked, "Synthetic", { version: 1, sourceUrl: "https://chatgpt.com", messages: [{ role: "user", content: "synthetic private body" }] });
  assert.equal((await openConversation(saved, await unlockVault(saved, password), saved.records[0]!)).messages[0]!.content, "synthetic private body");
  assert.deepEqual(vault, before);
  assert.equal(await vaultIdentity(saved), enrollment.vaultId);
  assert.equal((await unlockWithTouchId(saved, enrollment, wrapping)).extractable, false);
  assert.ok(!JSON.stringify(vault).includes(enrollment.ciphertext));
  assert.ok(!JSON.stringify(enrollment).includes(password));
});
test("wrapped keys bind vault, enrollment, ciphertext and the actual encrypted vault check", async () => {
  const { vault, wrapping, enrollment } = await setup();
  await assert.rejects(unlockWithTouchId(vault, enrollment, secret()));
  await assert.rejects(unlockWithTouchId(vault, { ...enrollment, enrollmentId: crypto.randomUUID() }, wrapping));
  const tampered = { ...enrollment, ciphertext: (enrollment.ciphertext[0] === "A" ? "B" : "A") + enrollment.ciphertext.slice(1) };
  await assert.rejects(unlockWithTouchId(vault, tampered, wrapping));
  const other = await createVault(password); await assert.rejects(unlockWithTouchId(other.vault, enrollment, wrapping));
  await assert.rejects(unlockWithTouchId({ ...vault, check: other.vault.check }, enrollment, wrapping));
  assert.throws(() => validateEnrollment({ ...enrollment, secret: "forbidden" }));
});

function transport() {
  const messages = new Set<(value: unknown) => void>(), disconnects = new Set<() => void>();
  let sent: Record<string, unknown> = {}; let closed = 0;
  const port = {
    postMessage(value: unknown) { sent = value as Record<string, unknown>; }, disconnect() { closed++; },
    onMessage: { addListener: (fn: (value: unknown) => void) => { messages.add(fn); }, removeListener: (fn: (value: unknown) => void) => { messages.delete(fn); } },
    onDisconnect: { addListener: (fn: () => void) => { disconnects.add(fn); }, removeListener: (fn: () => void) => { disconnects.delete(fn); } },
  };
  return { port, sent: () => sent, closed: () => closed, respond: (value: object) => { for (const fn of messages) fn(value); }, disconnect: () => { for (const fn of disconnects) fn(); } };
}
const binding = () => ({ vaultId: "a".repeat(64), enrollmentId: crypto.randomUUID() });
test("native requests correlate replies, accept only key material, and disconnect after one operation", async () => {
  const wire = transport(), abort = new AbortController();
  const result = nativeRequest("unlock", binding(), abort.signal, () => wire.port, () => undefined);
  const reply = { v: 1, id: wire.sent().id, ok: true, key: Buffer.from(secret()).toString("base64") };
  wire.respond(reply); const value = await result;
  assert.equal(value.secret?.length, 32); assert.equal(reply.key, ""); assert.equal(wire.closed(), 1); value.secret!.fill(0);
});
test("a Boolean biometric success, wrong correlation, or oversized response cannot unlock", async () => {
  for (const bad of [{}, { success: true }, { key: "A".repeat(100_000) }, { key: Buffer.from(secret()).toString("base64"), id: crypto.randomUUID() }]) {
    const wire = transport(); const pending = nativeRequest("unlock", binding(), new AbortController().signal, () => wire.port, () => undefined);
    wire.respond({ v: 1, id: wire.sent().id, ok: true, ...bad }); await assert.rejects(pending, /invalid response/); assert.equal(wire.closed(), 1);
  }
});
test("native cancellation/disconnection cannot revive a closed view through a late key reply", async () => {
  const wire = transport(), controller = new AbortController();
  const pending = nativeRequest("unlock", binding(), controller.signal, () => wire.port, () => undefined);
  controller.abort(); wire.respond({ v: 1, id: wire.sent().id, ok: true, key: Buffer.from(secret()).toString("base64") });
  await assert.rejects(pending, /cancelled/); assert.equal(wire.closed(), 1);
  const second = transport(); const other = nativeRequest("status", null, new AbortController().signal, () => second.port, () => "not installed");
  second.disconnect(); await assert.rejects(other, /not installed/);
});
