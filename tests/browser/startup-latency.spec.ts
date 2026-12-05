import { test, expect, chromium } from "@playwright/test";
import type { BrowserContext, Worker, Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createVault, addConversation } from "../../src/crypto";
import { createLegacyVault } from "../helpers/legacy-vault";
import { installFakePasskeys } from "../helpers/passkey";
import { syntheticImage } from "../helpers/images";
const password = "synthetic startup latency password";
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
let context: BrowserContext, worker: Worker, profile: string, id: string;

// Test-only gates emulate slow source IPC, provider verification, titles and
// legacy migration without OS credentials, real pages, or fixed sleeps.
function probes() {
  const control: any = { events: [], domains: [], sourceHeld: false, titlesHeld: false, legacyHeld: false };
  (window as any).latency = control;
  control.storageListeners = 0;
  const listen = chrome.storage.onChanged.addListener.bind(chrome.storage.onChanged);
  chrome.storage.onChanged.addListener = listener => { control.storageListeners++; listen(listener); };
  const get = navigator.credentials.get.bind(navigator.credentials);
  navigator.credentials.get = options => { control.events.push("GET_PASSKEY"); return get(options); };
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  (chrome.runtime as any).sendMessage = async (message: any) => {
    control.events.push(message.type);
    if (message.type === "CHAT_REQUEST" && control.sourceHeld) await new Promise<void>(r => { control.sourceRelease = r; });
    return send(message);
  };
  const connect = chrome.runtime.connect.bind(chrome.runtime);
  chrome.runtime.connect = ((options: any) => {
    const port = connect(options);
    if (options?.name === "HUSH_VAULT") {
      control.events.push("FULL_VAULT");
      const post = port.postMessage.bind(port);
      port.postMessage = message => {
        if (control.fullHeld) (control.fullFrames ??= []).push(() => post(message));
        else post(message);
      };
      control.fullRelease = () => { control.fullHeld = false; for (const send of control.fullFrames ?? []) send(); };
    }
    return port;
  }) as typeof chrome.runtime.connect;
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  crypto.subtle.decrypt = async (...args: Parameters<SubtleCrypto["decrypt"]>) => {
    const aad = (args[0] as AesGcmParams).additionalData;
    let domain: string | undefined;
    try { domain = JSON.parse(new TextDecoder().decode(aad))[2]; } catch { /* wrapping */ }
    control.domains.push(domain);
    if ((domain === "title" && control.titlesHeld) || (domain === "conversation" && control.legacyHeld)) {
      await new Promise<void>(r => { (control.decryptReleases ??= []).push(r); });
    }
    return decrypt(...args);
  };
  control.releaseDecrypt = () => { control.titlesHeld = false; control.legacyHeld = false; for (const r of control.decryptReleases ?? []) r(); };
}
async function page(query = "view=full", flags = ""): Promise<Page> {
  const p = await context.newPage();
  await p.addInitScript({ content: `(${installFakePasskeys.toString()})(${JSON.stringify(jwk)}); (${probes.toString()})(); ${flags}` });
  await p.goto(`chrome-extension://${id}/vault.html?${query}`);
  return p;
}
async function sourceId(): Promise<number> {
  const source = await context.newPage(); await source.goto("https://chatgpt.com/c/synthetic?temporary-chat=true");
  return worker.evaluate(async () => (await chrome.tabs.query({})).find(t => t.url?.startsWith("https://chatgpt.com/"))!.id!);
}
async function unlock(p: Page) {
  await expect(p.locator("#auth-submit")).toBeEnabled();
  await p.locator("#passphrase").fill(password); await p.locator("#auth-submit").click();
  await expect(p.locator("#lock-state")).toHaveText("UNLOCKED");
}
async function seed() {
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Image-heavy synthetic title", { version: 3, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [
    { role: "user", content: "image payload", format: "plain", attachments: [syntheticImage(512, 512, { noise: true })] },
  ] });
  await worker.evaluate(value => chrome.storage.local.set({ quietVault: value }), saved);
  return saved;
}
test.beforeAll(async () => {
  profile = await mkdtemp(join(tmpdir(), "hush-latency-"));
  const extension = resolve("dist");
  context = await chromium.launchPersistentContext(profile, { headless: true, channel: "chromium", args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  await context.route("https://**/*", route => route.fulfill({ contentType: "text/html", body: '<main><div data-message-author-role="user"><p>New captured synthetic chat</p></div><div data-message-author-role="assistant"><p>Synthetic reply</p></div></main>' }));
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker"); id = new URL(worker.url()).host;
});
test.beforeEach(async () => { for (const p of context.pages()) await p.close(); await worker.evaluate(() => chrome.storage.local.clear()); });
test.afterAll(async () => { await context?.close(); if (profile) await rm(profile, { recursive: true, force: true }); });

test("v2 auth never loads bodies, capture and persistence work while title decryption is held", async () => {
  await seed(); const tab = await sourceId();
  const p = await page(`view=full&sourceTab=${tab}`, "window.latency.titlesHeld = true; window.latency.fullHeld = true;");
  await expect(p.locator("#auth-submit")).toBeEnabled();
  expect(await p.evaluate(() => (window as any).latency.events.includes("FULL_VAULT"))).toBe(false);
  expect(await p.evaluate(() => (window as any).latency.storageListeners)).toBe(0);
  await unlock(p);
  await expect(p.locator("#capture")).toBeEnabled();
  console.log("synthetic image-vault readiness", await p.evaluate(() => {
    const at = (name: string) => performance.getEntriesByName(`hush:${name}`)[0]!.startTime;
    return { authToCaptureMs: at("capture-ready") - at("authenticated") };
  }));
  expect(await p.evaluate(() => (window as any).latency.domains.includes("title"))).toBe(false);
  await expect.poll(() => p.evaluate(() => !!(window as any).latency.fullRelease)).toBe(true);
  await p.evaluate(() => (window as any).latency.fullRelease());
  await expect.poll(() => p.evaluate(() => (window as any).latency.domains.includes("title"))).toBe(true);
  expect(await p.evaluate(() => (window as any).latency.domains.includes("conversation"))).toBe(false);
  await expect(p.locator(".record")).toHaveCount(0);
  await p.locator("#capture").click();
  await expect(p.locator("#save-panel")).toBeVisible();
  await p.locator("#chat-title").fill("Saved before titles finish");
  await p.locator("#save-form button[type=submit]").click();
  await expect(p.locator("#notice")).toContainText("Saved locally");
  expect(await worker.evaluate(async () => ((await chrome.storage.local.get("quietVault")).quietVault as any).records.length)).toBe(2);
  await p.evaluate(() => (window as any).latency.releaseDecrypt());
  await expect(p.locator(".record")).toHaveCount(2);
  expect(await p.evaluate(() => (window as any).latency.domains.includes("conversation"))).toBe(false);
  await p.locator(".record").filter({ hasText: "Image-heavy" }).click();
  await expect(p.locator("#reader")).toBeVisible();
  expect(await p.evaluate(() => (window as any).latency.domains.includes("conversation"))).toBe(true);
});

test("automatic passkey begins before bootstrap, and is not blocked by source inspection", async () => {
  await seed();
  const setup = await page(); await unlock(setup);
  await setup.locator("#settings").click(); await setup.locator("#touch-toggle").click();
  await setup.locator("#touch-passphrase").fill(password); await setup.locator("#touch-setup button[type=submit]").click();
  await expect(setup.locator("#touch-toggle")).toHaveAttribute("aria-checked", "true"); await setup.close();
  await worker.evaluate(() => chrome.storage.local.remove("hushAuthHeader"));
  const tab = await sourceId();
  const p = await page(`view=full&sourceTab=${tab}`, 'window.latency.sourceHeld = true; window.fakePasskey.mode = "hold";');
  await expect.poll(() => p.evaluate(() => window.fakePasskey.requests.length)).toBe(1);
  expect(await p.evaluate(() => (window as any).latency.events.includes("FULL_VAULT"))).toBe(false);
  // READ_AUTH bootstrap may finish while the synthetic authenticator is held,
  // but no encrypted body is transferred or validated in the page.
  const order = await p.evaluate(() => (window as any).latency.events as string[]);
  expect(order.indexOf("GET_PASSKEY")).toBeLessThan(order.indexOf("READ_AUTH"));
  await p.evaluate(() => window.fakePasskey.release!());
  await expect(p.locator("#lock-state")).toHaveText("UNLOCKED");
  await expect(p.locator("#capture")).toBeDisabled();
  await p.evaluate(() => { (window as any).latency.sourceHeld = false; (window as any).latency.sourceRelease(); });
  await expect(p.locator("#capture")).toBeEnabled();
  expect(await p.evaluate(() => (window as any).latency.events.filter((v: string) => v === "FULL_VAULT").length)).toBe(1);
});

test("locking while titles are delayed cannot repopulate plaintext", async () => {
  await seed(); const p = await page("view=full", "window.latency.titlesHeld = true;"); await unlock(p);
  await expect.poll(() => p.evaluate(() => (window as any).latency.domains.includes("title"))).toBe(true);
  await p.locator("#lock").click(); await p.evaluate(() => (window as any).latency.releaseDecrypt());
  await expect(p.locator("#lock-state")).toHaveText("LOCKED"); await expect(p.locator(".record")).toHaveCount(0);
  await expect(p.locator("body")).not.toContainText("Image-heavy synthetic title");
});

test("legacy upgrade permits capture but defers persistence until verified atomic migration", async () => {
  const { vault } = await createLegacyVault(password, [{ title: "Legacy synthetic title", body: { version: 1, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "user", content: "legacy body" }] } }]);
  await worker.evaluate(value => chrome.storage.local.set({ quietVault: value }), vault);
  const tab = await sourceId(); const p = await page(`view=full&sourceTab=${tab}`, "window.latency.legacyHeld = true;"); await unlock(p);
  await expect(p.locator("#capture")).toBeEnabled();
  await expect(p.locator("#archive-status")).toContainText("One-time title upgrade");
  await p.locator("#capture").click(); await expect(p.locator("#save-panel")).toBeVisible();
  await p.locator("#save-form button[type=submit]").click();
  expect(await worker.evaluate(async () => ((await chrome.storage.local.get("quietVault")).quietVault as any).version)).toBe(1);
  await p.evaluate(() => (window as any).latency.releaseDecrypt());
  await expect(p.locator("#notice")).toContainText("Saved locally");
  const saved: any = await worker.evaluate(async () => (await chrome.storage.local.get("quietVault")).quietVault);
  expect(saved.version).toBe(2); expect(saved.records).toHaveLength(2);
});
