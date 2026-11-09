import test from "node:test";
import assert from "node:assert/strict";
import { createPopupLauncher } from "../src/launch";

test("popup dispatch happens before asynchronous setup and API success needs UI confirmation", async () => {
  const events: string[] = [];
  const launcher = createPopupLauncher({ open() { events.push("open"); return Promise.resolve(); }, async repair() { events.push("repair"); return true; } });
  const result = launcher.open(7); let settled = false; void result.then(() => { settled = true; });
  assert.deepEqual(events, ["open"]);
  await Promise.resolve(); await Promise.resolve(); assert.equal(settled, false);
  launcher.opened(7); await result; assert.equal(settled, true);
});
test("an explicit rejection repairs stale action state once and retries the active-window popup", async () => {
  let calls = 0; let repairs = 0;
  const launcher = createPopupLauncher({
    open() {
      if (++calls === 1) return Promise.reject(new Error("No popup specified"));
      queueMicrotask(() => launcher.opened(3)); return Promise.resolve();
    },
    async repair(tabId) { assert.equal(tabId, 3); repairs++; return true; },
  });
  await launcher.open(3); assert.equal(calls, 2); assert.equal(repairs, 1);
});
test("native rejection retains the real error instead of reporting success", async () => {
  const launcher = createPopupLauncher({ async open() { throw new Error("Synthetic native denial"); }, async repair() { return true; } });
  await assert.rejects(launcher.open(4), /browser refused.*Synthetic native denial/);
});
test("a silent no-op times out without opening a fallback or accepting another tab's confirmation", async () => {
  let calls = 0;
  const launcher = createPopupLauncher({ async open() { calls++; }, async repair() { throw new Error("Must not retry a silent no-op"); } }, 10);
  const result = launcher.open(4); launcher.opened(5);
  await assert.rejects(result, /did not confirm that Hush opened/); assert.equal(calls, 1);
});
test("a loaded UI succeeds even if the browser never settles its popup promise", async () => {
  const launcher = createPopupLauncher({ open: () => new Promise(() => undefined), async repair() { return true; } });
  const result = launcher.open(4); launcher.opened(4); await result;
});
test("late API rejection after timeout cannot trigger a surprise retry", async () => {
  let reject!: (reason: Error) => void; let repairs = 0;
  const launcher = createPopupLauncher({ open: () => new Promise<void>((_, fail) => { reject = fail; }), async repair() { repairs++; return true; } }, 10);
  await assert.rejects(launcher.open(4), /did not confirm/);
  reject(new Error("Late failure")); await Promise.resolve(); await Promise.resolve();
  assert.equal(repairs, 0);
});
test("double clicks share one launch and invalid tab IDs never reach browser APIs", async () => {
  let calls = 0;
  const launcher = createPopupLauncher({ async open() { calls++; }, async repair() { return true; } });
  const first = launcher.open(4); const second = launcher.open(4);
  assert.equal(first, second); assert.equal(calls, 1);
  launcher.opened(4); await first;
  await assert.rejects(launcher.open(-1), /Invalid source tab/);
  assert.equal(calls, 1);
});
