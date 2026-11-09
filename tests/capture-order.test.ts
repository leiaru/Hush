import test from "node:test";
import assert from "node:assert/strict";
import { CaptureOrder } from "../src/capture-order";
import type { CaptureEntry } from "../src/capture-order";

const entry = (id: string, content = id): CaptureEntry => ({ id, message: { role: "assistant", format: "markdown", content } });
const frame = (...ids: string[]) => ids.map(id => entry(id));

test("overlapping windows reconstruct history backwards and verify forwards without guessing authors", () => {
  const capture = new CaptureOrder();
  for (const ids of [["e", "f"], ["c", "d", "e"], ["a", "b", "c"], ["b", "c", "d"], ["d", "e", "f"]]) capture.add(frame(...ids));
  assert.deepEqual(capture.finish(new Set(["a", "b", "c", "d", "e", "f"])).map(message => message.content), ["a", "b", "c", "d", "e", "f"]);
});
test("overlap probes do not accept a skipped window or mutate the verified order", () => {
  const capture = new CaptureOrder(); capture.add(frame("a", "b"));
  assert.equal(capture.overlaps(frame("d", "e")), false);
  assert.throws(() => capture.assertOverlap(frame("d", "e")), /continuous message order/);
  assert.equal(capture.size, 2);
  assert.equal(capture.overlaps(frame("b", "c")), true);
  capture.add(frame("b", "c"));
  assert.deepEqual(capture.finish(new Set(["a", "b", "c"])).map(message => message.content), ["a", "b", "c"]);
});

test("identical messages with distinct identities stay separate", () => {
  const capture = new CaptureOrder(); capture.add([entry("a", "same"), entry("b", "same")]);
  assert.equal(capture.finish(new Set(["a", "b"])).length, 2);
});
test("missing overlap, duplicate identity and changed content fail rather than save pieces", () => {
  const capture = new CaptureOrder(); capture.add(frame("a", "b"));
  assert.throws(() => capture.add(frame("c", "d")), /continuous message order/);
  assert.throws(() => capture.add(frame("a", "a")), /continuous message order/);
  assert.throws(() => capture.add([entry("a", "changed")]), /message changed/);
});
test("cycles, ambiguous ordering and missing verification messages are rejected", () => {
  const cycle = new CaptureOrder(); cycle.add(frame("a", "b")); cycle.add(frame("b", "a"));
  assert.throws(() => cycle.finish(new Set(["a", "b"])), /continuous message order/);
  const fork = new CaptureOrder(); fork.add(frame("a", "b")); fork.add(frame("a", "c"));
  assert.throws(() => fork.finish(new Set(["a", "b", "c"])), /continuous message order/);
  const missing = new CaptureOrder(); missing.add(frame("a", "b"));
  assert.throws(() => missing.finish(new Set(["b"])), /verification pass/);
});
test("the collector enforces size limits instead of silently truncating", () => {
  const capture = new CaptureOrder();
  assert.throws(() => capture.add([entry("a", "x".repeat(1024 * 1024))]), /Nothing was truncated/);
  assert.throws(() => new CaptureOrder().add(Array.from({ length: 2001 }, (_, i) => entry(String(i)))), /Nothing was truncated/);
});
