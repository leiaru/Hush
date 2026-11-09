import { test, expect, chromium } from "@playwright/test";
import type { BrowserContext, Page, Worker } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createVault, addConversation } from "../../src/crypto";
import { installFakePasskeys } from "../helpers/passkey";

const password = "synthetic popup only passphrase";
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
const virtualOptions = { protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true,
  hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true, hasHmacSecret: true };
let context: BrowserContext, worker: Worker, wire: WebSocket, profile: string, extensionId: string;
const root = { send: rootCommand, detach: async () => { wire?.close(); } };
let mode = "ok";
let serial = 0;
const responses = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
interface Popup { targetId: string; sessionId: string; ready: boolean; authenticatorId?: string; assertions: number }
const popups: Popup[] = [];
const errors: string[] = [];
function rootCommand<T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> {
  const id = ++serial;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { responses.delete(id); reject(new Error(`Popup CDP did not answer ${method}`)); }, 10_000);
    responses.set(id, { resolve: value => resolve(value as T), reject, timer });
    try { wire.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
    catch (error) { clearTimeout(timer); responses.delete(id); reject(error); }
  });
}
function command<T = Record<string, unknown>>(popup: Popup, method: string, params: object = {}): Promise<T> {
  return rootCommand<T>(method, params, popup.sessionId);
}
async function evaluate<T>(popup: Popup, expression: string): Promise<T> {
  const result = await command<{ result: { value: T }; exceptionDetails?: unknown }>(popup, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(`Synthetic popup evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
  return result.result.value;
}
async function state(popup: Popup) {
  return evaluate<{ locked: string; ready: boolean; authenticating: boolean; loaded: boolean; requests: number; preview: number; title: string; notice: string } | null>(popup, `(() => {
    const auth = document.querySelector('#auth-submit'); if (!auth) return null;
    return { locked: document.querySelector('#lock-state').textContent, ready: !auth.disabled,
      loaded: document.readyState === 'complete', authenticating: !document.querySelector('#touch-progress').hidden,
      requests: window.fakePasskey?.requests.length ?? -1, preview: document.querySelectorAll('#preview-content .message').length,
      title: document.querySelector('#chat-title').value, notice: document.querySelector('#notice').textContent };
  })()`);
}
async function click(popup: Popup, id: string) { await evaluate(popup, `document.getElementById(${JSON.stringify(id)}).click()`); }
async function fill(popup: Popup, id: string, value: string) { await evaluate(popup, `document.getElementById(${JSON.stringify(id)}).value = ${JSON.stringify(value)}`); }
async function submit(popup: Popup, id: string) { await evaluate(popup, `document.getElementById(${JSON.stringify(id)}).requestSubmit()`); }
async function stored() { return worker.evaluate(() => chrome.storage.local.get(null)); }
async function fullPage(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/vault.html?view=full`);
  await expect(page.locator("#auth-submit")).toBeEnabled(); return page;
}
async function seed(enroll = true): Promise<{ page: Page; source: Page }> {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Synthetic popup record", { version: 1, sourceUrl: "https://chatgpt.com", messages: [{ role: "user", content: "synthetic saved popup message" }] });
  await worker.evaluate(value => chrome.storage.local.set({ quietVault: value }), saved);
  const page = await fullPage();
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  if (enroll) {
    await page.locator("#settings").click(); await page.locator("#touch-toggle").click();
    await page.locator("#touch-passphrase").fill(password); await page.locator("#touch-setup").evaluate(form => (form as HTMLFormElement).requestSubmit());
    await expect(page.locator("#touch-toggle")).toHaveAttribute("aria-checked", "true"); await page.locator("#close-settings").click();
  }
  const source = await context.newPage(); await source.goto("https://chatgpt.com/?temporary-chat=true");
  await expect(source.locator("#quiet-vault-button")).toBeAttached(); return { page, source };
}
async function open(source: Page): Promise<Popup> {
  const count = popups.length;
  await source.bringToFront();
  const bounds = (await source.locator("#quiet-vault-button").boundingBox())!;
  await source.mouse.click(bounds.x + 18, bounds.y + 18);
  await expect.poll(() => popups.length).toBe(count + 1);
  const popup = popups[count]!;
  await expect.poll(() => ({ ready: popup.ready, errors })).toEqual({ ready: true, errors: [] });
  await expect.poll(() => state(popup).then(value => !!value?.loaded && (value.ready || value.authenticating))).toBe(true);
  return popup;
}

test.beforeAll(async () => {
  profile = await mkdtemp(join(tmpdir(), "hush-popup-auth-"));
  const extension = resolve("dist");
  context = await chromium.launchPersistentContext(profile, { headless: true, channel: "chromium", args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"] });
  // Full tabs (including background handoff destinations) get a synchronous
  // mock before execution. Actual popup targets are handled by the paused CDP
  // path below so the virtual-hardware case still exercises the browser API.
  await context.addInitScript({ content: `if (location.protocol === 'chrome-extension:' && !chrome.extension.getViews({ type: 'popup' }).includes(window)) { (${installFakePasskeys.toString()})(${JSON.stringify(jwk)}); }` });
  await context.route("https://**/*", route => route.fulfill({ contentType: "text/html", body: `<title>Synthetic popup chat</title><main><div data-message-author-role="user"><p>unsaved popup draft message</p></div><div data-message-author-role="assistant"><p>synthetic reply</p></div></main>` }));
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  extensionId = new URL(worker.url()).host;
  // This endpoint belongs ONLY to the disposable browser just launched above.
  // Raw flattened CDP supports pre-execution setup on non-tab popup targets;
  // Playwright's public CDPSession API does not route flattened child commands.
  const [port, endpoint] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split("\n");
  wire = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
  await new Promise<void>((resolve, reject) => { wire.addEventListener("open", () => resolve(), { once: true }); wire.addEventListener("error", () => reject(new Error("Synthetic browser CDP connection failed")), { once: true }); });
  wire.addEventListener("message", message => {
    const value = JSON.parse(String(message.data));
    if (value.id) {
      const pending = responses.get(value.id); if (!pending) return;
      responses.delete(value.id); clearTimeout(pending.timer);
      if (value.error) pending.reject(new Error(value.error.message)); else pending.resolve(value.result);
    } else if (value.method === "WebAuthn.credentialAsserted") {
      const popup = popups.find(item => item.sessionId === value.sessionId); if (popup) popup.assertions++;
    } else if (value.method === "Target.attachedToTarget") {
      const event = value.params;
      const popup: Popup = { targetId: event.targetInfo.targetId, sessionId: event.sessionId, ready: false, assertions: 0 };
      // No inspecting DevTools window is opened; protocol attachment does not
      // exercise the popup's DevTools-window keep-open exception.
      popups.push(popup);
      void (async () => {
        if (!event.waitingForDebugger || event.targetInfo.type !== "other") throw new Error("Popup did not pause before execution");
        await command(popup, "Page.enable");
        if (mode === "virtual") {
          await command(popup, "WebAuthn.enable", { enableUI: false });
          const result = await command<{ authenticatorId: string }>(popup, "WebAuthn.addVirtualAuthenticator", { options: virtualOptions });
          popup.authenticatorId = result.authenticatorId;
        } else {
          await command(popup, "Page.addScriptToEvaluateOnNewDocument", { source: `(${installFakePasskeys.toString()})(${JSON.stringify(jwk)}); window.fakePasskey.mode = ${JSON.stringify(mode)};` });
        }
        await command(popup, "Runtime.runIfWaitingForDebugger"); popup.ready = true;
      })().catch(error => { errors.push(String(error)); });
    }
  });
  await root.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "other" }, { exclude: true }] });
});
test.beforeEach(async () => {
  for (const popup of popups.splice(0)) await root.send("Target.closeTarget", { targetId: popup.targetId }).catch(() => undefined);
  for (const page of context.pages()) await page.close();
  await worker.evaluate(() => chrome.storage.local.clear()); mode = "ok"; errors.length = 0;
});
test.afterAll(async () => { await root?.detach(); await context?.close(); await rm(profile, { recursive: true, force: true }); });

test("opening the actual toolbar popup starts one Touch ID request without an Unlock click or another tab", async () => {
  const { page, source } = await seed(); const before = await stored();
  const tabs = await worker.evaluate(async () => (await chrome.tabs.query({})).length);
  const windows = await worker.evaluate(async () => (await chrome.windows.getAll()).length);
  const popup = await open(source);
  await expect.poll(() => state(popup).then(value => value?.locked)).toBe("UNLOCKED");
  expect((await state(popup))!.requests).toBe(1);
  expect(await page.evaluate(() => chrome.extension.getViews({ type: "popup" }).length)).toBe(1);
  expect(await worker.evaluate(async () => (await chrome.tabs.query({})).length)).toBe(tabs);
  expect(await worker.evaluate(async () => (await chrome.windows.getAll()).length)).toBe(windows);
  expect(await stored()).toEqual(before);
  const screenshot = await command<{ data: string }>(popup, "Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile("test-results/hush-popup-touch-051.png", Buffer.from(screenshot.data, "base64"));
  await click(popup, "lock");
  await evaluate(popup, `window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange'))`);
  expect((await state(popup))!.locked).toBe("LOCKED"); expect((await state(popup))!.requests).toBe(1);
  // A new popup must authenticate anew, even while another view is unlocked.
  await root.send("Target.closeTarget", { targetId: popup.targetId });
  const reopened = await open(source); await expect.poll(() => state(reopened).then(value => value?.locked)).toBe("UNLOCKED");
  expect((await state(reopened))!.requests).toBe(1); await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
});

test("cancelling automatic popup Touch ID keeps the popup usable with passphrase recovery and no retry loop", async () => {
  const { source } = await seed(); mode = "hold"; const popup = await open(source);
  await expect.poll(() => state(popup).then(value => value?.requests)).toBe(1);
  const screenshot = await command<{ data: string }>(popup, "Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile("test-results/hush-popup-authenticating-051.png", Buffer.from(screenshot.data, "base64"));
  await click(popup, "cancel-touch"); await expect.poll(() => state(popup).then(value => value?.ready)).toBe(true);
  await evaluate(popup, `window.fakePasskey.mode = 'ok'; window.fakePasskey.release()`);
  await evaluate(popup, `window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange'))`);
  expect((await state(popup))!.locked).toBe("LOCKED"); expect((await state(popup))!.requests).toBe(1);
  await fill(popup, "passphrase", password); await submit(popup, "auth-form");
  await expect.poll(() => state(popup).then(value => value?.locked)).toBe("UNLOCKED");
});

test("a missing or unsupported popup passkey does not force a tab or repeatedly prompt", async () => {
  const { source } = await seed(); mode = "missing"; const popup = await open(source);
  await expect.poll(() => state(popup).then(value => value?.ready)).toBe(true);
  expect((await state(popup))!.locked).toBe("LOCKED"); expect((await state(popup))!.requests).toBe(1);
  await evaluate(popup, `window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange'))`);
  expect((await state(popup))!.requests).toBe(1);
  await evaluate(popup, `window.fakePasskey.mode = 'ok'`); await click(popup, "touch-unlock");
  await expect.poll(() => state(popup).then(value => value?.locked)).toBe("UNLOCKED"); expect((await state(popup))!.requests).toBe(2);
});

test("a popup closed during verification cannot share its pending unlock with its next opening", async () => {
  const { source } = await seed(); mode = "hold"; const popup = await open(source);
  await expect.poll(() => state(popup).then(value => value?.requests)).toBe(1);
  await root.send("Target.closeTarget", { targetId: popup.targetId });
  const next = await open(source); await expect.poll(() => state(next).then(value => value?.requests)).toBe(1);
  expect((await state(next))!.locked).toBe("LOCKED");
  await evaluate(next, `window.fakePasskey.mode = 'ok'; window.fakePasskey.release()`);
  await expect.poll(() => state(next).then(value => value?.locked)).toBe("UNLOCKED");
});

test("real browser WebAuthn/PRF works in the actual popup and auto-authenticates on simulated foreground after reload",  async () => {
  const { source } = await seed(false); mode = "virtual";
  const tabs = await worker.evaluate(async () => (await chrome.tabs.query({})).length);
  const popup = await open(source);
  await fill(popup, "passphrase", password); await submit(popup, "auth-form");
  await expect.poll(() => state(popup).then(value => value?.locked)).toBe("UNLOCKED");
  await click(popup, "settings"); await click(popup, "touch-toggle");
  await fill(popup, "touch-passphrase", password); await submit(popup, "touch-setup");
  await expect.poll(() => evaluate(popup, `document.querySelector('#touch-toggle').getAttribute('aria-checked')`)).toBe("true");
  expect(popup.assertions).toBeGreaterThanOrEqual(1);
  const assertions = popup.assertions;
  // Same real popup target, new document/session; virtual credential persists.
  // Do not invoke any platform authenticator or refresh a real provider chat.
  await command(popup, "Page.reload");
  // Programmatic reload leaves this existing popup widget unfocused; even
  // Page.bringToFront does not restore its renderer focus. This is a simulated
  // foreground transition, not evidence of OS-dialog focus behavior. Fresh
  // popup openings above test actual focus without emulation. Do NOT weaken
  // the production focus guard or inject an Unlock click/user activation.
  await expect.poll(() => evaluate(popup, `document.readyState`)).toBe("complete");
  await command(popup, "Emulation.setFocusEmulationEnabled", { enabled: true });
  await expect.poll(() => evaluate(popup, `document.hasFocus()`)).toBe(true);
  await expect.poll(() => popup.assertions).toBe(assertions + 1);
  await expect.poll(() => state(popup).then(value => value?.locked)).toBe("UNLOCKED");
  await evaluate(popup, `document.querySelector('.record').click()`);
  await expect.poll(() => evaluate(popup, `document.querySelector('#read-content').textContent`)).toContain("synthetic saved popup message");
  expect(await worker.evaluate(async () => (await chrome.tabs.query({})).length)).toBe(tabs);
});

test("an enrolled popup transfers an unsaved draft through independent automatic authentication in each view", async () => {
  const { source } = await seed(); const before = await stored();
  const popup = await open(source); await expect.poll(() => state(popup).then(value => value?.locked)).toBe("UNLOCKED");
  await click(popup, "capture"); await expect.poll(() => state(popup).then(value => value?.preview)).toBe(2);
  await fill(popup, "chat-title", "Still unsaved after Touch ID");
  const newPage = context.waitForEvent("page"); await click(popup, "expand"); const archive = await newPage;
  await expect(archive.locator("#chat-title")).toHaveValue("Still unsaved after Touch ID");
  await expect(archive.locator("#lock-state")).toHaveText("UNLOCKED");
  expect(await archive.evaluate(() => window.fakePasskey.requests.map(item => item.op))).toEqual(["get"]);
  const count = popups.length; await archive.locator("#expand").click();
  await expect.poll(() => popups.length).toBe(count + 1); const destination = popups[count]!;
  await expect.poll(() => destination.ready).toBe(true);
  await expect.poll(() => state(destination).then(value => value?.title)).toBe("Still unsaved after Touch ID");
  expect((await state(destination))!.requests).toBe(1); expect((await state(destination))!.preview).toBe(2);
  expect(await stored()).toEqual(before);
});

test("the actual toolbar popup can review and copy a layout diagnostic without another tab or authentication", async () => {
  const { page, source } = await seed(); const before = await stored();
  await source.evaluate(() => {
    const turn = document.createElement("div"); turn.setAttribute("data-talvt-turn-state", "PRIVATE-STATE");
    const p = document.createElement("p"); p.textContent = "PRIVATE-POPUP-REPLY"; turn.append(p); document.querySelector("main")!.append(turn);
  });
  const tabs = await worker.evaluate(async () => (await chrome.tabs.query({})).length);
  const popup = await open(source);
  await expect.poll(() => state(popup).then(value => value?.locked)).toBe("UNLOCKED");
  await evaluate(popup, `Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.copiedDiagnostic = text; } } })`);
  await click(popup, "capture");
  await expect.poll(() => evaluate(popup, `!document.querySelector('#capture-diagnostic').hidden`)).toBe(true);
  const report = await evaluate<string>(popup, `document.querySelector('#capture-diagnostic-report').textContent`);
  expect(JSON.parse(report).reason).toBe("retry-limit"); expect(report).not.toMatch(/PRIVATE|chatgpt\.com/);
  await evaluate(popup, `document.querySelector('#capture-diagnostic-details').open = true; document.querySelector('#copy-capture-diagnostic').scrollIntoView({block:'center'})`);
  expect(await evaluate(popup, `document.documentElement.scrollWidth <= innerWidth && (() => { const r = document.querySelector('#copy-capture-diagnostic').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`)).toBe(true);
  await click(popup, "copy-capture-diagnostic");
  await expect.poll(() => evaluate(popup, `window.copiedDiagnostic`)).toBe(report);
  const screenshot = await command<{ data: string }>(popup, "Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile("test-results/hush-popup-diagnostic-052.png", Buffer.from(screenshot.data, "base64"));
  expect((await state(popup))!.requests).toBe(1);
  expect(await worker.evaluate(async () => (await chrome.tabs.query({})).length)).toBe(tabs);
  expect(await page.evaluate(() => chrome.extension.getViews({ type: "popup" }).length)).toBe(1);
  expect(await stored()).toEqual(before);
  await click(popup, "lock");
  expect(await evaluate(popup, `document.querySelector('#capture-diagnostic-report').textContent`)).toBe("");
  expect((await state(popup))!.requests).toBe(1);
});

test("popup expiry clears the preview without automatically starting another authentication", async () => {
  const { source } = await seed(); const popup = await open(source);
  await expect.poll(() => state(popup).then(value => value?.locked)).toBe("UNLOCKED");
  await click(popup, "capture"); await expect.poll(() => state(popup).then(value => value?.preview)).toBe(2);
  await evaluate(popup, `const expired = Date.now() + 31 * 60_000; Date.now = () => expired; window.dispatchEvent(new Event('focus'))`);
  expect((await state(popup))!.locked).toBe("LOCKED"); expect((await state(popup))!.preview).toBe(0); expect((await state(popup))!.requests).toBe(1);
});

test("a new full archive view also auto-authenticates once rather than asking for a second click", async () => {
  const { page } = await seed();
  const second = await fullPage(); await expect(second.locator("#lock-state")).toHaveText("UNLOCKED");
  expect(await second.evaluate(() => window.fakePasskey.requests.map(item => item.op))).toEqual(["get"]);
  await second.locator("#lock").click(); await second.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(second.locator("#lock-state")).toHaveText("LOCKED"); await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
});
