import { test } from "node:test";
import assert from "node:assert/strict";
import { captureDiagnosticText, readCaptureDiagnostic } from "../src/capture-diagnostic";
import type { CaptureDiagnostic } from "../src/capture-diagnostic";
import { startCapture, CaptureFailure } from "../src/capture-client";
import { installCaptureBridge } from "../src/capture-bridge";

function report(): CaptureDiagnostic {
  const shape = { tree: [{ parent: -1, element: { tag: "div" as const, markers: ["live-turn" as const], children: 2, connected: true, display: "other" as const, invisible: false } }], treeTruncated: false, witnessPaths: [], pathsTruncated: false };
  return { format: "hush-capture-layout", version: 1, provider: "chatgpt", phase: "starting", reason: "retry-limit", elapsedMs: 1510, recoveryMs: 1500, reads: 40,
    witnesses: { total: 1, disconnected: 0, changed: 0, notCaptured: null }, initial: shape, final: structuredClone(shape) };
}

test("capture diagnostics accept only the closed structural schema and a numeric app version", () => {
  const value = report();
  assert.deepEqual(readCaptureDiagnostic(value), value);
  assert.deepEqual(JSON.parse(captureDiagnosticText(value, "0.5.2")), { hushVersion: "0.5.2", ...value });
  assert.throws(() => captureDiagnosticText(value, "https://private.example/secret"));
  assert.equal(readCaptureDiagnostic(Object.assign(Object.create({ private: "secret" }), value)), null);
});

test("capture diagnostics reject extra data and arbitrary strings at every nesting level", () => {
  const inject: ((value: any) => void)[] = [
    v => v.text = "PRIVATE", v => v.url = "https://private.example", v => v.phase = "PRIVATE",
    v => v.reason = "PRIVATE", v => v.provider = "PRIVATE", v => v.format = "PRIVATE",
    v => v.witnesses.text = "PRIVATE", v => v.initial.html = "PRIVATE", v => v.final.html = "PRIVATE",
    v => v.initial.tree[0].id = "PRIVATE", v => v.initial.tree[0].element.tag = "private-custom-tag",
    v => v.initial.tree[0].element.markers.push("data-private-attribute"),
    v => v.initial.tree[0].element.class = "PRIVATE", v => v.initial.tree[0].element.display = "PRIVATE",
    v => v.initial.witnessPaths = [[{ ...v.initial.tree[0].element, text: "PRIVATE" }]],
    v => v.final.witnessPaths = [[{ ...v.final.tree[0].element, markers: ["PRIVATE"] }]],
  ];
  for (const mutate of inject) { const value = report(); mutate(value); assert.equal(readCaptureDiagnostic(value), null); }
});

test("capture diagnostic arrays, ancestry indices, counters and missing fields are bounded", () => {
  const inject: ((value: any) => void)[] = [
    v => v.initial.tree = Array(33).fill(v.initial.tree[0]),
    v => v.initial.witnessPaths = Array(5).fill([]),
    v => v.initial.witnessPaths = [Array(9).fill(v.initial.tree[0].element)],
    v => v.initial.tree[0].parent = 0,
    v => v.initial.tree.push({ ...v.initial.tree[0], parent: 1 }),
    v => v.initial.tree[0].element.markers = ["live-turn", "live-turn"],
    v => v.elapsedMs = NaN, v => v.reads = -1, v => v.recoveryMs = 1_000_001,
    v => v.witnesses.total = "PRIVATE", v => v.initial.tree[0].element.connected = "PRIVATE",
    v => delete v.final, v => v.initial.tree = [],
  ];
  for (const mutate of inject) { const value = report(); mutate(value); assert.equal(readCaptureDiagnostic(value), null); }
  for (const value of [null, undefined, "PRIVATE", [], 1]) assert.equal(readCaptureDiagnostic(value), null);
});

function event() {
  const listeners: ((value?: any) => void)[] = [];
  return { addListener: (listener: (value?: any) => void) => listeners.push(listener), emit: (value?: any) => listeners.forEach(listener => listener(value)) };
}
function port() {
  let disconnected = false;
  return { name: "HUSH_CAPTURE", sender: {}, onMessage: event(), onDisconnect: event(), sent: [] as any[],
    postMessage(value: unknown) { this.sent.push(value); },
    disconnect() { if (!disconnected) { disconnected = true; this.onDisconnect.emit(); } },
    get disconnected() { return disconnected; } };
}

test("capture client preserves a validated diagnostic but drops malformed extras and legacy errors still work", async () => {
  for (const diagnostic of [report(), { ...report(), text: "PRIVATE" }, undefined]) {
    const transport = port();
    Object.assign(globalThis, { chrome: { runtime: { connect: () => transport } } });
    const job = startCapture(7, () => {});
    const rejection = assert.rejects(job.result, error => {
      assert.ok(error instanceof CaptureFailure);
      assert.equal(error.message, "Original failure");
      assert.deepEqual(error.diagnostic, readCaptureDiagnostic(diagnostic)); return true;
    });
    transport.onMessage.emit({ type: "ERROR", error: "Original failure", diagnostic });
    await rejection; assert.equal(transport.disconnected, true);
  }
});

test("capture client cancellation rejects once and ignores a late diagnostic", async () => {
  const transport = port();
  Object.assign(globalThis, { chrome: { runtime: { connect: () => transport } } });
  const job = startCapture(7, () => {});
  const rejection = assert.rejects(job.result, error => {
    assert.ok(error instanceof Error); assert.match(error.message, /cancelled/); assert.equal(error instanceof CaptureFailure, false); return true;
  });
  job.cancel(); transport.onMessage.emit({ type: "ERROR", error: "Late failure", diagnostic: report() });
  await rejection;
});

test("capture bridge forwards only validated diagnostic fields and keeps error/disconnect behavior", async () => {
  for (const diagnostic of [report(), { ...report(), text: "PRIVATE" }]) {
    const connect = event(); const owner = port(); const child = port();
    Object.assign(globalThis, { chrome: { runtime: { onConnect: connect }, tabs: { connect: () => child } } });
    installCaptureBridge(() => true, async () => {});
    connect.emit(owner); owner.onMessage.emit({ type: "START", tabId: 7 });
    await Promise.resolve();
    child.onMessage.emit({ type: "ERROR", error: "Original failure", diagnostic, extra: "PRIVATE" });
    assert.deepEqual(owner.sent, [{ type: "ERROR", error: "Original failure", diagnostic: readCaptureDiagnostic(diagnostic) }]);
    assert.equal(owner.disconnected, true); assert.equal(child.disconnected, true);
  }
});
