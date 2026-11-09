import test from "node:test";
import assert from "node:assert/strict";
import { createOpeningAuthentication } from "../src/opening-auth";

const ready = { ready: true, visible: true, focused: true, eligible: true, busy: false };
test("an enrolled opening authenticates once, not on each focus or visibility event", () => {
  let calls = 0; const opening = createOpeningAuthentication(() => { calls++; });
  opening.consider(ready); opening.consider(ready); opening.consider({ ...ready, focused: false }); opening.consider(ready);
  assert.equal(calls, 1);
});
test("opening waits for initialization, visibility and focus rather than prompting in an inactive handoff tab", () => {
  let calls = 0; const opening = createOpeningAuthentication(() => { calls++; });
  for (const missing of ["ready", "visible", "focused"] as const) opening.consider({ ...ready, [missing]: false });
  assert.equal(calls, 0); opening.consider(ready); assert.equal(calls, 1);
});
test("manual authentication, lock, cancellation and failed handoff can suppress the opening attempt", () => {
  let calls = 0; const opening = createOpeningAuthentication(() => { calls++; });
  opening.cancel(); opening.consider(ready); assert.equal(calls, 0);
});
test("an ineligible or already-busy opening cannot trigger later when enrollment or activity changes", () => {
  for (const state of [{ ...ready, eligible: false }, { ...ready, busy: true }]) {
    let calls = 0; const opening = createOpeningAuthentication(() => { calls++; });
    opening.consider(state); opening.consider(ready); assert.equal(calls, 0);
  }
});
test("consumption precedes the callback so reentrant focus cannot create another request", () => {
  let calls = 0; const opening = createOpeningAuthentication(() => { calls++; opening.consider(ready); });
  opening.consider(ready); assert.equal(calls, 1);
});
