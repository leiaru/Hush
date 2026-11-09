import { test } from "node:test";
import assert from "node:assert/strict";
import { createChatConnection } from "../src/connection";
import type { ChatTransport } from "../src/connection";

const absent = () => new Error("Could not establish connection. Receiving end does not exist.");
function fake() {
  const state = { url: "https://chatgpt.com/?temporary-chat=true", connected: false, injections: 0, sends: 0 };
  const transport: ChatTransport = {
    async getTab() { return { url: state.url }; },
    async send() { state.sends++; if (!state.connected) throw absent(); return { ok: true }; },
    async inject() { state.injections++; state.connected = true; },
  };
  return { state, transport };
}

test("a missing receiver is injected once and the request is retried", async () => {
  const { state, transport } = fake();
  assert.deepEqual(await createChatConnection(transport).request(1, "INSPECT_CHAT"), { ok: true });
  assert.equal(state.injections, 1);
  assert.equal(state.sends, 2);
});

test("an obsolete listener that answers with nothing is replaced once", async () => {
  for (const empty of [undefined, null]) {
    const { state, transport } = fake();
    transport.send = async () => state.connected ? { ok: true } : empty;
    assert.deepEqual(await createChatConnection(transport).request(1, "PING_HUSH"), { ok: true });
    assert.equal(state.injections, 1);
  }
});

test("a healthy receiver and content-level errors are never reinjected or retried", async () => {
  const { state, transport } = fake(); state.connected = true;
  const connection = createChatConnection(transport);
  await connection.request(1, "PING_HUSH");
  transport.send = async () => ({ ok: false, error: "The response is still streaming." });
  assert.deepEqual(await connection.request(1, "CAPTURE_CHAT"), { ok: false, error: "The response is still streaming." });
  transport.send = async () => { throw new Error("The message port closed before a response was received."); };
  await assert.rejects(connection.request(1, "CAPTURE_CHAT"), /message port closed/);
  assert.equal(state.injections, 0);
});

test("concurrent missing-receiver requests share an injection", async () => {
  const { state, transport } = fake();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let started!: () => void;
  const injecting = new Promise<void>(resolve => { started = resolve; });
  transport.inject = async () => { state.injections++; started(); await blocked; state.connected = true; };
  const connection = createChatConnection(transport);
  const requests = [connection.request(1, "INSPECT_CHAT"), connection.request(1, "PING_HUSH")];
  await injecting;
  release();
  await Promise.all(requests);
  assert.equal(state.injections, 1);
});

test("injection failure and an absent receiver after injection explain safe recovery", async () => {
  for (const inject of [async () => { throw new Error("Cannot access contents of url."); }, async () => {}]) {
    const { transport } = fake(); transport.inject = inject;
    await assert.rejects(createChatConnection(transport).request(1, "INSPECT_CHAT"), error => {
      assert.match(String(error), /allow Hush access to this site.*Retry connection/);
      assert.doesNotMatch(String(error), /Receiving end does not exist/);
      return true;
    });
  }
});

test("failed repair is cleared so a later explicit retry can succeed", async () => {
  const { state, transport } = fake();
  const inject = transport.inject;
  transport.inject = async () => { throw new Error("Permission withheld"); };
  const connection = createChatConnection(transport);
  await assert.rejects(connection.request(1, "PING_HUSH"));
  transport.inject = inject;
  await connection.request(1, "PING_HUSH");
  assert.equal(state.connected, true);
});

test("unsupported, closed, invalid, and navigated tabs are never injected", async () => {
  const { state, transport } = fake();
  const connection = createChatConnection(transport);
  for (const url of ["https://example.test/", "https://chatgpt.com.evil.test/", "http://chatgpt.com/"]) {
    state.url = url;
    await assert.rejects(connection.request(1, "CAPTURE_CHAT"), /no longer a supported/);
  }
  for (const id of [-1, NaN, 1.5]) await assert.rejects(connection.request(id, "PING_HUSH"), /Invalid source tab/);
  transport.getTab = async () => { throw new Error("No tab"); };
  await assert.rejects(connection.request(1, "PING_HUSH"), /no longer available/);
  let calls = 0;
  transport.getTab = async () => ({ url: ++calls === 1 ? "https://chatgpt.com/" : "https://example.test/" });
  await assert.rejects(connection.request(1, "CAPTURE_CHAT"), /no longer a supported/);
  assert.equal(state.injections, 0);
});

test("a URL hidden by withheld site access gives permission guidance without injecting", async () => {
  const { state, transport } = fake();
  transport.getTab = async () => ({});
  await assert.rejects(createChatConnection(transport).request(1, "INSPECT_CHAT"), /allow Hush access to this site/);
  assert.equal(state.injections, 0);
  assert.equal(state.sends, 0);
});

test("navigation during injection prevents delivery to the new unrelated page", async () => {
  const { state, transport } = fake();
  transport.inject = async () => { state.url = "https://example.test/"; };
  await assert.rejects(createChatConnection(transport).request(1, "CAPTURE_CHAT"), /no longer a supported/);
  assert.equal(state.sends, 1);
});
