import test from "node:test";
import assert from "node:assert/strict";
import { createUnlockSession, sessionMinutes } from "../src/session";
import { validateSettings } from "../src/settings";

test("session choices default to 30 minutes without changing explicitly saved durations", () => {
  assert.equal(validateSettings(undefined).sessionMinutes, 30);
  assert.equal(validateSettings({ version: 1, sessionMinutes: 60 }).sessionMinutes, 60);
  for (const value of [5, 30, 60]) assert.equal(sessionMinutes(value), value);
  for (const value of [0, -1, 6, "60", Infinity, null]) assert.throws(() => sessionMinutes(value));
  assert.throws(() => validateSettings({ version: 1, sessionMinutes: 60, key: "secret" }));
});
test("fixed expiry cannot be extended by repeated activity checks or delayed callbacks", () => {
  let time = 1000; const session = createUnlockSession(() => time, () => time);
  session.start(5); const deadline = session.deadline();
  time += 299_999; assert.equal(session.valid(), true); assert.equal(session.deadline(), deadline);
  time++; assert.equal(session.valid(), false);
  time += 60_000; assert.equal(session.valid(), false); assert.equal(session.remaining(), 0);
});
test("sleep is counted even if the monotonic clock pauses", () => {
  let wall = 1_000, mono = 1_000; const session = createUnlockSession(() => wall, () => mono);
  session.start(30); wall += 30 * 60_000; mono += 1;
  assert.equal(session.valid(), false);
});
test("clock rollback fails closed and cannot resurrect an expired session", () => {
  let wall = 10_000, mono = 10_000; const session = createUnlockSession(() => wall, () => mono);
  session.start(60); wall--; mono++;
  assert.equal(session.valid(), false); wall = 10_000; assert.equal(session.valid(), false);
});
test("views have independent fixed sessions and settings only affect the next authentication", () => {
  let now = 0; const first = createUnlockSession(() => now, () => now), second = createUnlockSession(() => now, () => now);
  first.start(5); now += 60_000; second.start(60);
  now = 5 * 60_000; assert.equal(first.valid(), false); assert.equal(second.valid(), true);
  second.clear(); assert.equal(second.valid(), false);
  first.start(30); assert.equal(first.remaining(), 30 * 60_000);
});
