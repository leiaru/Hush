import test from "node:test";
import assert from "node:assert/strict";
import { CHUNK_UNITS, JsonReader, JsonWriter, sendJson } from "../src/transfer";
import { createVaultStore } from "../src/store";
import { createVault } from "../src/crypto";
import { base64ToBytes, bytesToBase64 } from "../src/schema";
import { installVaultTransfer, requestVault } from "../src/vault-transfer";
import { installCaptureBridge } from "../src/capture-bridge";
import { startCapture } from "../src/capture-client";
import { changeView, receiveViewState } from "../src/view";
import { sealViewState } from "../src/handoff";
import { syntheticImage } from "./helpers/images";

function frames(value: unknown, max = 8 * CHUNK_UNITS) {
  const writer = new JsonWriter(value, max), result: Record<string, unknown>[] = [];
  while (true) { const frame = writer.next(); result.push(frame); if (frame.type === "JSON_END") return result; }
}
function event() {
  const listeners = new Set<(...args: any[]) => void>();
  return { addListener: (fn: (...args: any[]) => void) => listeners.add(fn), removeListener: (fn: (...args: any[]) => void) => listeners.delete(fn),
    emit: (...args: any[]) => { for (const fn of [...listeners]) fn(...args); }, get size() { return listeners.size; } };
}
function pair(name = "HUSH_VAULT") {
  let disconnected = false;
  const endpoints = [0, 1].map(index => ({ name, sender: { id: "synthetic", frameId: 0 }, onMessage: event(), onDisconnect: event(), sent: [] as any[],
    postMessage(value: unknown) { if (disconnected) throw new Error("Disconnected"); this.sent.push(value); queueMicrotask(() => endpoints[1 - index]!.onMessage.emit(value)); },
    disconnect() { if (disconnected) return; disconnected = true; queueMicrotask(() => endpoints.forEach(port => port.onDisconnect.emit())); },
  }));
  return { client: endpoints[0]!, server: endpoints[1]! };
}

test("bulk base64 decoding preserves all byte values and padding without relaxing input checks", () => {
  for (const length of [0, 1, 2, 3, 256, CHUNK_UNITS, CHUNK_UNITS + 1, CHUNK_UNITS + 2]) {
    const bytes = Uint8Array.from({ length }, (_, index) => index % 256);
    assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes);
  }
  for (const value of ["AAAA\n", "A", "A===", "-AAA", "AA=A", "===="]) assert.throws(() => base64ToBytes(value));
});

test("bounded JSON framing preserves UTF-8, escaping and surrogate pairs across chunks", () => {
  const value = { text: "a".repeat(CHUNK_UNITS - 10) + "😀é漢字" + "\\\"\n".repeat(CHUNK_UNITS), tail: null };
  const wire = frames(value, 16 * CHUNK_UNITS), reader = new JsonReader(16 * CHUNK_UNITS);
  let result;
  for (const frame of wire) {
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) < 8 * CHUNK_UNITS);
    result = reader.push(frame);
  }
  assert.deepEqual(result, { done: true, value });
  assert.throws(() => reader.push(wire[0]));
  const relay = new JsonReader(16 * CHUNK_UNITS, false);
  for (const frame of wire) result = relay.push(frame);
  assert.deepEqual(result, { done: true, value: undefined });
});

test("JSON framing bounds actual UTF-8 bytes and rejects malformed, reordered, repeated or truncated frames", () => {
  assert.throws(() => new JsonWriter({ value: "é".repeat(100) }, 150));
  const valid = frames({ value: "x".repeat(2 * CHUNK_UNITS) });
  for (const mutate of [
    (wire: any[]) => { wire[0].bytes = 9 * CHUNK_UNITS; },
    (wire: any[]) => { wire[0].extra = true; },
    (wire: any[]) => { wire[0].length = 0; },
    (wire: any[]) => { wire[0].bytes++; },
    (wire: any[]) => { wire[1].seq++; },
    (wire: any[]) => { wire[1].data = "x"; },
    (wire: any[]) => { wire[1].data += "x"; },
    (wire: any[]) => { wire.splice(2, 0, wire[1]); },
    (wire: any[]) => { wire.splice(1, 1); },
    (wire: any[]) => { wire[wire.length - 1].extra = true; },
  ]) {
    const wire = structuredClone(valid); mutate(wire); const reader = new JsonReader(8 * CHUNK_UNITS);
    assert.throws(() => { for (const frame of wire) reader.push(frame); });
    assert.throws(() => reader.push(valid[0])); reader.clear();
  }
  const reader = new JsonReader(8 * CHUNK_UNITS); reader.push(valid[0]); reader.clear();
  assert.throws(() => reader.push(valid[1]));
});

test("chunk send uses acknowledgments for backpressure and removes listeners after success", async () => {
  const { client, server } = pair(); Object.assign(globalThis, { chrome: { runtime: {} } });
  const reader = new JsonReader(8 * CHUNK_UNITS); let value: unknown;
  server.onMessage.addListener(frame => {
    const result = reader.push(frame); if (result.done) value = result.value;
    server.postMessage({ type: "JSON_ACK", seq: frame.seq });
  });
  await sendJson(client as any, { text: "x".repeat(3 * CHUNK_UNITS) }, 8 * CHUNK_UNITS);
  assert.deepEqual(value, { text: "x".repeat(3 * CHUNK_UNITS) });
  assert.equal(client.onMessage.size, 0); assert.equal(client.onDisconnect.size, 0);
});

test("chunk send rejects wrong acknowledgments, disconnect, abort and a deadline guard without sending more data", async () => {
  for (const stop of ["wrong ack", "disconnect", "abort", "deadline"]) {
    const { client, server } = pair(); Object.assign(globalThis, { chrome: { runtime: {} } });
    const controller = new AbortController(); let current = true;
    server.onMessage.addListener(frame => {
      if (stop === "disconnect") server.disconnect();
      else if (stop === "abort") controller.abort();
      else { if (stop === "deadline") current = false; server.postMessage({ type: "JSON_ACK", seq: stop === "wrong ack" ? 99 : frame.seq }); }
    });
    await assert.rejects(sendJson(client as any, { text: "x".repeat(2 * CHUNK_UNITS) }, 8 * CHUNK_UNITS, () => current, controller.signal));
    assert.equal(client.sent.length, 1); assert.equal(client.onMessage.size, 0); assert.equal(client.onDisconnect.size, 0);
  }
});

test("vault chunk RPC preserves CAS, rejects untrusted ports and does not commit cancelled partial requests", async () => {
  const onConnect = event(); let currentPair: ReturnType<typeof pair>;
  Object.assign(globalThis, { chrome: { runtime: { onConnect, connect() {
    currentPair = pair(); queueMicrotask(() => onConnect.emit(currentPair.server)); return currentPair.client;
  } } } });
  let stored: unknown = null, writes = 0;
  const store = createVaultStore({ read: async () => stored, write: async value => { writes++; stored = value; } });
  installVaultTransfer(sender => sender.id === "synthetic", store);
  const first = (await createVault("synthetic vault transfer passphrase")).vault;
  assert.equal(await requestVault({ type: "READ_VAULT" }, () => true).result, null);
  assert.deepEqual(await requestVault({ type: "COMMIT_VAULT", vault: first, expectedRevision: null }, () => true).result, first);
  assert.deepEqual(await requestVault({ type: "READ_VAULT" }, () => true).result, first);
  await assert.rejects(requestVault({ type: "COMMIT_VAULT", vault: { ...first, revision: crypto.randomUUID() }, expectedRevision: null }, () => true).result, /changed in another window/);
  const pending = requestVault({ type: "COMMIT_VAULT", vault: first, expectedRevision: first.revision }, () => true);
  const rejected = assert.rejects(pending.result, /cancelled/); pending.cancel(); await rejected;
  assert.equal(writes, 1);
  const hostile = pair(); hostile.server.sender.id = "other"; let closed = false;
  hostile.client.onDisconnect.addListener(() => { closed = true; }); onConnect.emit(hostile.server);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(closed, true); assert.equal(writes, 1);
});

test("capture chunks cross the non-retaining bridge and cancel safely on expiry or explicit cancellation", async () => {
  const value = { coverage: "loaded" as const, snapshot: { version: 3 as const, provider: "gemini" as const, mode: "temporary" as const,
    suggestedTitle: "Synthetic", sourceUrl: "https://gemini.google.com/app", messages: [{ role: "user" as const, content: "", format: "plain" as const, attachments: [syntheticImage(768, 512, { noise: true })] }] } };
  for (const stop of ["none", "expiry", "cancel"]) {
    const owner = pair("HUSH_CAPTURE"), child = pair("HUSH_CAPTURE"), onConnect = event();
    Object.assign(globalThis, { chrome: { runtime: { onConnect, connect() { queueMicrotask(() => onConnect.emit(owner.server)); return owner.client; } }, tabs: { connect: () => child.client } } });
    installCaptureBridge(sender => sender.id === "synthetic", async () => {});
    let current = true, sent: Promise<void> | undefined;
    let job: ReturnType<typeof startCapture>;
    owner.client.onMessage.addListener(frame => {
      if (frame.type === "JSON_CHUNK" && stop === "expiry") current = false;
      if (frame.type === "JSON_CHUNK" && stop === "cancel") job.cancel();
    });
    child.server.onMessage.addListener(frame => {
      if (frame.type === "START") { sent = sendJson(child.server as any, value, 8 * CHUNK_UNITS); void sent.catch(() => undefined); }
    });
    job = startCapture(7, () => {}, () => current);
    if (stop === "none") assert.deepEqual(await job.result, value);
    else await assert.rejects(job.result, /cancelled/);
    await sent?.catch(() => undefined);
    assert.ok(owner.server.sent.filter(frame => frame.type === "JSON_CHUNK").every(frame => frame.data.length <= CHUNK_UNITS));
  }
});

test("capture keepalives are job-owned, preserve the deadline and stop on every terminal path", async t => {
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  for (const stop of ["complete", "cancel", "expiry", "error", "disconnect", "timeout"]) {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    try {
      const owner = pair("HUSH_CAPTURE"), child = pair("HUSH_CAPTURE"), onConnect = event();
      Object.assign(globalThis, { chrome: { runtime: { onConnect, connect() { queueMicrotask(() => onConnect.emit(owner.server)); return owner.client; } }, tabs: { connect: () => child.client } } });
      installCaptureBridge(() => true, async () => {});
      let current = true, progress = 0, ownerClosed = false, childClosed = false;
      owner.server.onDisconnect.addListener(() => { ownerClosed = true; });
      child.server.onDisconnect.addListener(() => { childClosed = true; });
      const job = startCapture(7, () => { progress++; }, () => current);
      const outcome = job.result.then(value => ({ value, error: null }), error => ({ value: null, error: error as Error }));
      await flush();
      assert.deepEqual(owner.client.sent, [{ type: "START", tabId: 7 }]);
      t.mock.timers.tick(10_000); await flush();
      assert.deepEqual(owner.client.sent.at(-1), { type: "KEEPALIVE" });
      assert.deepEqual(child.client.sent, [{ type: "START" }]);
      assert.equal(progress, 0);
      if (stop === "complete") child.server.postMessage({ type: "DONE", value: { coverage: "loaded" } });
      if (stop === "cancel") job.cancel();
      if (stop === "expiry") { current = false; t.mock.timers.tick(10_000); }
      if (stop === "error") child.server.postMessage({ type: "ERROR", error: "Synthetic capture failure" });
      if (stop === "disconnect") child.server.disconnect();
      if (stop === "timeout") t.mock.timers.tick(230_000);
      const result = await outcome; await flush();
      if (stop === "complete") assert.equal(result.error, null);
      else assert.match(result.error!.message, stop === "timeout" ? /timed out/ : stop === "error" ? /Synthetic capture failure/ : stop === "disconnect" ? /disconnected/ : /cancelled/);
      assert.equal(ownerClosed, true); assert.equal(childClosed, true);
      const sent = owner.client.sent.length;
      t.mock.timers.tick(300_000); await flush();
      assert.equal(owner.client.sent.length, sent);
      if (stop === "expiry") assert.equal(owner.client.sent.filter(frame => frame.type === "KEEPALIVE").length, 1);
    } finally { t.mock.timers.reset(); }
  }
});

test("capture bridge rejects unsolicited, malformed and source-originated keepalives", async () => {
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  for (const kind of ["before start", "extra field", "source"]) {
    const owner = pair("HUSH_CAPTURE"), child = pair("HUSH_CAPTURE"), onConnect = event();
    Object.assign(globalThis, { chrome: { runtime: { onConnect }, tabs: { connect: () => child.client } } });
    installCaptureBridge(() => true, async () => {}); onConnect.emit(owner.server);
    if (kind !== "before start") { owner.client.postMessage({ type: "START", tabId: 7 }); await flush(); }
    (kind === "source" ? child.server : owner.client).postMessage(kind === "extra field" ? { type: "KEEPALIVE", payload: "unexpected" } : { type: "KEEPALIVE" });
    await flush();
    assert.equal(owner.server.sent.at(-1).type, "ERROR");
    assert.match(owner.server.sent.at(-1).error, /Invalid capture (keepalive|response)/);
  }
});

test("direct handoff chunks bind recipient identity and order, retain the source on failure and recheck both sessions", async () => {
  const { vault, key } = await createVault("synthetic view transfer passphrase");
  for (const stop of ["none", "order", "source expiry", "destination expiry"]) {
    const token = crypto.randomUUID(), origin = `chrome-extension://${"a".repeat(32)}`;
    const destinationUrl = `${origin}/vault.html?view=full&handoff=${token}`;
    const envelope = await sealViewState(key, vault.kdf.salt, token, { pending: { version: 2, sourceUrl: "https://gemini.google.com/app", provider: "gemini", mode: "temporary", suggestedTitle: "Synthetic",
      messages: [{ role: "user", content: "x".repeat(900_000), format: "plain" }] }, title: "Draft", manualConfirmed: false, coverage: "loaded", selectedId: null, search: "", renameTitle: null });
    const onMessage = event(), pagehide = event(), removed: number[] = [], wire: any[] = [];
    let sourceCurrent = true, destinationCurrent = true, accepted: unknown, revoked = 0;
    const controller = new AbortController();
    Object.assign(globalThis, { location: new URL(destinationUrl), history: { replaceState() {} }, window: {
      addEventListener: (_type: string, callback: () => void) => pagehide.addListener(callback), removeEventListener: (_type: string, callback: () => void) => pagehide.removeListener(callback), close() {},
    }, chrome: { runtime: { id: "synthetic", getURL: (path: string) => origin + path, onMessage,
      sendMessage: async (message: any) => {
        const abort = message.type === "VIEW_ABORT";
        if (message.type === "VIEW_CHUNK" && message.seq === 1) {
          if (stop === "order") message = { ...message, seq: 9 };
          if (stop === "source expiry") sourceCurrent = false;
          if (stop === "destination expiry") destinationCurrent = false;
          for (const sender of [
            { id: "synthetic", url: destinationUrl, documentId: "wrong-document", frameId: 0 },
            { id: "synthetic", url: destinationUrl, documentId: "destination", frameId: 1 },
            { id: "other", url: destinationUrl, documentId: "destination", frameId: 0 },
            { id: "synthetic", url: `file:///vault.html?handoff=${token}`, documentId: "destination", frameId: 0 },
            { id: "synthetic", url: `chrome-extension://${"b".repeat(32)}/vault.html?handoff=${token}`, documentId: "destination", frameId: 0 },
          ]) {
            let forgedResponse = false;
            onMessage.emit(message, sender, () => { forgedResponse = true; }); assert.equal(forgedResponse, false);
          }
        }
        let response: any;
        onMessage.emit(message, { id: "synthetic", url: abort ? `${origin}/vault.html` : destinationUrl, documentId: abort ? "source" : "destination", frameId: 0 }, (value: any) => { response = value; });
        if (response?.frame) wire.push(response.frame);
        return abort ? { ok: true } : response;
      } }, tabs: { getCurrent: async () => ({ id: 1 }), create: async () => ({ id: 2 }), update: async () => ({}), remove: async (id: number) => { removed.push(id); } } } });
    const source = changeView(false, 7, token, envelope, controller.signal, () => sourceCurrent);
    const sourceResult = source.then(() => "done", () => "failed");
    const destination = receiveViewState(token, vault.kdf.salt, value => { accepted = value; }, () => { revoked++; }, () => destinationCurrent);
    if (stop === "none") {
      assert.equal(await destination, true); assert.equal(await sourceResult, "done");
      assert.deepEqual(accepted, envelope); assert.deepEqual(removed, [1]); assert.equal(revoked, 0);
      assert.ok(wire.length >= 4); assert.ok(wire.every(frame => Buffer.byteLength(JSON.stringify(frame)) < 8 * CHUNK_UNITS));
    } else {
      await assert.rejects(destination); controller.abort(); assert.equal(await sourceResult, "failed");
      assert.equal(accepted, undefined); assert.ok(!removed.includes(1));
    }
    pagehide.emit();
  }
});

test("queued vault writes recheck cancellation after storage reads and before dispatch", async () => {
  const first = (await createVault("synthetic queued commit passphrase")).vault;
  let current = true, writes = 0;
  const store = createVaultStore({ read: async () => { current = false; return null; }, write: async () => { writes++; } });
  await assert.rejects(store.commit(first, null, () => current), /cancelled/); assert.equal(writes, 0);
});
