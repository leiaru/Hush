import { test, expect, chromium } from "@playwright/test";
import type { BrowserContext, Page, Worker } from "@playwright/test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createVault as createEncryptedVault, addConversation, openTitle, unlockVault } from "../../src/crypto";
import { createLegacyVault } from "../helpers/legacy-vault";
import { validateVault } from "../../src/schema";
import { installFakePasskeys } from "../helpers/passkey";
import { syntheticImage } from "../helpers/images";
const fakePair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const fakeJwk = await crypto.subtle.exportKey("jwk", fakePair.privateKey);

let context: BrowserContext;
let worker: Worker;
let profile: string;
let extensionId: string;
const password = "otter fern moonstone paper lantern";
const secret = "synthetic-private-message-42891";

function fixture(host: string, mode = "temporary"): string {
  const claude = host === "claude.ai";
  const control = claude
    ? `<button id="mode" aria-label="${mode === "temporary" ? "Exit incognito" : "Use incognito"}">Incognito</button>`
    : `<button id="mode" aria-pressed="${mode === "temporary"}">Temporary chat</button>`;
  const messages = claude
    ? `<div data-testid="user-message"><p>${secret}</p></div><div data-testid="assistant-message"><div class="font-claude-response"><p>Here is a safe answer.</p><pre><code class="language-ts">const n = 7;\n  // preserve indentation</code></pre><button>Copy</button></div></div>`
    : `<div data-message-author-role="user"><div class="whitespace-pre-wrap">${secret}</div></div><div data-message-author-role="assistant"><div class="markdown"><p>Here is a safe answer.</p><pre><code class="language-ts">const n = 7;\n  // preserve indentation</code></pre><p>&lt;img src=x onerror=alert(1)&gt;</p><button aria-label="Exit temporary chat">Fake control inside a message</button></div><button>Copy</button></div>`;
  return `<!doctype html><html lang="en"><head><title>A synthetic conversation - ${claude ? "Claude" : "ChatGPT"}</title><style>body{font:16px system-ui;margin:0;background:#faf9f5}header{padding:25px;border-bottom:1px solid #ddd}main{max-width:700px;margin:35px auto}main>div{padding:20px}#composer{position:fixed;bottom:20px;left:20%;width:60%;height:55px;border:1px solid #ccc}button{padding:10px}pre{background:#eee;padding:16px}</style></head><body><header>${control}</header><aside>Unrelated sidebar secret</aside><main>${messages}<textarea id="composer" aria-label="Message">Unsent draft must not be saved</textarea></main></body></html>`;
}
async function site(host = "chatgpt.com", mode = "temporary"): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`https://${host}/chat/synthetic?mode=${mode}`);
  return page;
}
async function dilSite(): Promise<Page> {
  const source = await site();
  const html = await readFile(new URL("./fixtures/chatgpt-dil.html", import.meta.url), "utf8");
  await source.evaluate(markup => {
    document.querySelector("header")!.replaceChildren();
    document.querySelector("main")!.innerHTML = markup;
    history.replaceState({}, "", "/c/synthetic-dil?temporary-chat=true");
  }, html);
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  return source;
}
// Synthetic virtualization model using the DIL fixture's message boundaries.
// This tests collection mechanics, not every possible live virtualization layout.
async function virtualChat(stableIds = true): Promise<Page> {
  const source = await dilSite();
  await source.evaluate(stable => {
    const main = document.querySelector("main")!;
    const template = main.firstElementChild!.cloneNode(true) as HTMLElement;
    const pane = document.createElement("div"); pane.id = "history";
    pane.style.cssText = "height:680px;overflow-y:auto;overflow-anchor:none;padding:0";
    main.replaceChildren(pane);
    const render = () => {
      const start = Math.max(0, Math.floor(pane.scrollTop / 340) - 1);
      const end = Math.min(18, start + 5);
      const before = document.createElement("div"); before.style.height = `${start * 340}px`;
      const after = document.createElement("div"); after.style.height = `${(18 - end) * 340}px`;
      const nodes: HTMLElement[] = [before];
      for (let i = start; i < end; i++) {
        const turn = template.cloneNode(true) as HTMLElement;
        turn.style.cssText = "height:340px;overflow:hidden;box-sizing:border-box";
        for (const node of turn.querySelectorAll("[data-chatgpt-search-unit-key]")) node.setAttribute("data-chatgpt-search-unit-key", stable ? `${i}-${node.getAttribute("data-chatgpt-search-unit-key")}` : "");
        for (const node of turn.querySelectorAll("[data-chatgpt-selection-message-id]")) node.setAttribute("data-chatgpt-selection-message-id", stable ? `reply-${i}` : "");
        turn.querySelector("[data-user-message-bubble] .whitespace-pre-wrap")!.textContent = i === 4 || i === 5 ? "A legitimately repeated question" : `Question ${i}`;
        turn.querySelector("[data-dil-message-id]")!.innerHTML = `<p>Reply ${i}</p><pre><code class="language-js">  const index = ${i};\n</code></pre>`;
        nodes.push(turn);
      }
      pane.replaceChildren(...nodes, after);
    };
    pane.addEventListener("scroll", render); render();
    pane.scrollTop = pane.scrollHeight; render();
  }, stableIds);
  await expect.poll(() => source.locator("#history").evaluate(el => Math.round(el.scrollHeight - el.clientHeight - el.scrollTop))).toBe(0);
  return source;
}
async function captureReply(source: Page) {
  return worker.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url)!;
    return chrome.tabs.sendMessage(tab.id!, { type: "CAPTURE_CHAT" }, { frameId: 0 });
  }, source.url());
}
async function vaultPage(source?: Page, readyTimeout = 5000): Promise<Page> {
  let query = "view=full";
  if (source) {
    const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)?.id, source.url());
    expect(tabId).toBeDefined(); query += `&sourceTab=${tabId}`;
  }
  const page = await context.newPage();
  // Opening an enrolled view now requests verification automatically. Block the
  // OS path before navigation; individual tests install a double or CDP virtual
  // authenticator explicitly. Never prompt real hardware in this test profile.
  await page.addInitScript(() => {
    if (location.protocol !== "chrome-extension:") return;
    const credentials = navigator.credentials;
    Object.defineProperty(window, "testRealCredentials", { configurable: true, value: credentials });
    Object.defineProperty(navigator, "credentials", { configurable: true, value: {
      get: async () => { throw new DOMException("Synthetic initial cancellation", "NotAllowedError"); },
      create: async () => { throw new DOMException("Test authenticator not installed", "NotAllowedError"); },
    } });
  });
  await page.goto(`chrome-extension://${extensionId}/vault.html?${query}`);
  await expect(page.locator("#auth-submit")).toBeEnabled({ timeout: readyTimeout });
  await expect(page.getByRole("heading", { name: "Hush", exact: true })).toBeVisible();
  await expect(page).toHaveTitle("Hush — local chat archive");
  return page;
}
async function popupAction(controller: Page, action: { fill?: Record<string, string>; click?: string; submit?: string }): Promise<void> {
  await controller.evaluate(action => {
    const popup = chrome.extension.getViews({ type: "popup" })[0];
    if (!popup) throw new Error("No native toolbar popup");
    for (const [selector, value] of Object.entries(action.fill ?? {})) {
      const input = popup.document.querySelector(selector) as HTMLInputElement; input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    if (action.click) (popup.document.querySelector(action.click) as HTMLElement).click();
    if (action.submit) (popup.document.querySelector(action.submit) as HTMLFormElement).requestSubmit();
  }, action);
}
async function popupState(controller: Page) {
  return controller.evaluate(() => {
    const popup = chrome.extension.getViews({ type: "popup" })[0];
    if (!popup) return null;
    const doc = popup.document;
    // Chrome can expose a popup view before its document has finished parsing.
    // Let the existing readiness poll retry instead of dereferencing absent fields.
    if (["chat-title", "manual-confirm", "rename-title", "search", "auth-submit"].some(id => !doc.getElementById(id))) return null;
    return {
      locked: doc.querySelector("#lock-state")?.textContent,
      notice: doc.querySelector("#notice")?.textContent,
      title: (doc.querySelector("#chat-title") as HTMLInputElement).value,
      preview: doc.querySelectorAll("#preview-content .message").length,
      reader: doc.querySelectorAll("#read-content .message").length,
      manualConfirmed: (doc.querySelector("#manual-confirm") as HTMLInputElement).checked,
      renameTitle: (doc.querySelector("#rename-title") as HTMLInputElement).value,
      search: (doc.querySelector("#search") as HTMLInputElement).value,
      ready: !(doc.querySelector("#auth-submit") as HTMLButtonElement).disabled,
      width: popup.innerWidth, height: popup.innerHeight,
    };
  });
}
async function openPopup(source: Page, controller: Page): Promise<void> {
  await source.bringToFront();
  const rail = (await source.locator("#quiet-vault-button").boundingBox())!;
  await source.mouse.click(rail.x + 18, rail.y + 18);
  await expect.poll(async () => (await popupState(controller))?.ready).toBe(true);
}
async function pageLockControl(source: Page, name: string, click = false) {
  const cdp = await context.newCDPSession(source);
  try {
    const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const nodes = [root]; let host: typeof root | undefined;
    while (nodes.length) {
      const node = nodes.pop()!;
      const index = node.attributes?.indexOf("id") ?? -1;
      if (index >= 0 && node.attributes![index + 1] === "quiet-vault-button") { host = node; break; }
      nodes.push(...(node.children ?? []));
    }
    const shadow = [...(host?.shadowRoots ?? [])];
    while (shadow.length) {
      const node = shadow.pop()!;
      const index = node.attributes?.indexOf("data-hush-control") ?? -1;
      if (index >= 0 && node.attributes![index + 1] === name) {
        const { outerHTML } = await cdp.send("DOM.getOuterHTML", { nodeId: node.nodeId });
        let visible = false;
        try {
          const { model } = await cdp.send("DOM.getBoxModel", { nodeId: node.nodeId }); visible = true;
          if (click) await source.mouse.click((model.border[0]! + model.border[4]!) / 2, (model.border[1]! + model.border[5]!) / 2);
        } catch (error) { if (click) throw error; }
        return { html: outerHTML, visible };
      }
      shadow.push(...(node.children ?? []));
    }
    return null;
  } finally { await cdp.detach(); }
}
async function create(page: Page): Promise<void> {
  await page.locator("#passphrase").fill(password);
  await page.locator("#confirmation").fill(password);
  await page.locator("#auth-submit").click();
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
}
async function save(page: Page, title = "A title I chose", manual = false): Promise<void> {
  await page.locator("#capture").click();
  await expect(page.locator("#save-panel")).toBeVisible();
  await page.locator("#chat-title").fill(title);
  if (manual) await page.locator("#manual-confirm").check();
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator("#notice")).toContainText("Saved locally");
}
async function stored(): Promise<Record<string, unknown>> {
  return worker.evaluate(() => chrome.storage.local.get(null));
}
async function disconnectSource(source: Page): Promise<void> {
  const result = await worker.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url)!;
    await chrome.scripting.executeScript({ target: { tabId: tab.id! }, func: () => {
      (globalThis as typeof globalThis & { __hushContent?: { dispose(): void } }).__hushContent?.dispose();
    } });
    try { await chrome.tabs.sendMessage(tab.id!, { type: "PING_HUSH" }, { frameId: 0 }); return "still connected"; }
    catch (error) { return String(error); }
  }, source.url());
  expect(result).toContain("Receiving end does not exist");
}

async function geminiSite(): Promise<Page> {
  const page = await context.newPage();
  const html = await readFile(new URL("./fixtures/gemini.html", import.meta.url), "utf8");
  await page.route("https://gemini.google.com/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Google Gemini</title>${html}` }));
  await page.goto("https://gemini.google.com/app");
  await expect(page.locator("#quiet-vault-button")).toHaveCount(1);
  return page;
}
async function inspectMode(source: Page): Promise<string> {
  return worker.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url)!;
    return (await chrome.tabs.sendMessage(tab.id!, { type: "INSPECT_CHAT" }, { frameId: 0 })).value.mode;
  }, source.url());
}

async function geminiImages(source: Page): Promise<void> {
  await source.evaluate(async data => {
    const turn = document.querySelector(".conversation-container")!;
    const second = turn.cloneNode(true) as Element; turn.parentElement!.append(second);
    second.querySelector(".query-text")!.remove();
    for (const [index, item] of [turn, second].entries()) {
      const region = item.querySelector("user-query-content .file-preview-container")!;
      region.innerHTML = '<user-query-file-carousel><div class="scrollable-area"><div></div></div></user-query-file-carousel>';
      for (let i = 0; i <= index; i++) {
        const card = document.createElement("user-query-file-preview");
        card.innerHTML = '<div class="file-preview-container"><button class="preview-image-button"><img class="preview-image" alt="Uploaded image preview"></button></div>';
        region.querySelector(".scrollable-area > div")!.append(card);
        const img = card.querySelector("img")!; img.src = `data:image/png;base64,${data}`; await img.decode();
      }
    }
  }, syntheticImage(160, 120).data);
}

async function readImageCopies(page: Page, selector: string): Promise<string[]> {
  const images = page.locator(selector), copies: string[] = [];
  for (let index = 0; index < await images.count(); index++) {
    const image = images.nth(index); await image.scrollIntoViewIfNeeded();
    await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/);
    copies.push(await image.evaluate(async node => {
      const image = node as HTMLImageElement; await image.decode();
      if (image.naturalWidth !== 160 || image.naturalHeight !== 120) throw new Error("Unexpected synthetic image size");
      return image.src;
    }));
  }
  return copies;
}

test("Gemini images remain local through preview, save, rename, lock and encrypted backup restore", async () => {
  const source = await geminiSite(); await geminiImages(source);
  const page = await vaultPage(source); await create(page); const before = await stored();
  const requests: string[] = []; page.on("request", request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content img")).toHaveCount(3);
  await expect(page.locator("#preview-content .message-author h3")).toHaveText(["You", "Gemini", "You", "Gemini"]);
  expect(await stored()).toEqual(before);
  const copies = await readImageCopies(page, "#preview-content img");
  expect(copies[0]).toBe(copies[1]); expect(copies[1]).toBe(copies[2]);
  await expect(page.locator("#preview-content .message-image").first()).toContainText("page-available still copy");
  await page.getByRole("button", { name: "View actual size", exact: true }).first().click();
  await expect(page.getByRole("button", { name: "Fit image", exact: true })).toHaveAttribute("aria-pressed", "true");
  await source.evaluate(() => document.querySelectorAll("user-query-file-preview").forEach(card => card.remove()));
  await page.locator("#chat-title").fill("Image archive"); await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator("#notice")).toContainText("Saved locally");
  expect(JSON.stringify(await stored())).not.toContain(copies[0]!.slice(22));
  await page.locator(".record").click(); await expect(page.locator("#read-content img")).toHaveCount(3);
  await page.locator("#rename-record").click(); await page.locator("#rename-title").fill("Renamed images");
  await page.getByRole("button", { name: "Save title", exact: true }).click();
  await expect(page.locator("#reader-title")).toHaveText("Renamed images");
  const downloadEvent = page.waitForEvent("download"); await page.locator("#export").click();
  const bytes = await readFile((await (await downloadEvent).path())!);
  expect(bytes.toString()).not.toContain(copies[0]!.slice(22));
  await page.locator("#lock").click(); await expect(page.locator("#read-content img, #preview-content img")).toHaveCount(0);
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await page.locator("#restore").click();
  await page.locator("#backup-file").setInputFiles({ name: "synthetic-images.hush.json", mimeType: "application/json", buffer: bytes });
  await page.locator("#backup-password").fill(password); await page.locator("#replace-confirm").check();
  await page.getByRole("button", { name: "Verify & restore" }).click();
  await expect(page.locator("#notice")).toContainText("Backup verified and restored");
  await page.locator(".record").click();
  await expect(page.locator("#read-content img")).toHaveCount(3);
  expect(await readImageCopies(page, "#read-content img")).toEqual(copies);
  await page.locator("#read-content img").first().scrollIntoViewIfNeeded();
  await expect(page.locator("#read-content img").first()).toHaveAttribute("src", /^data:image\/png;base64,/);
  await page.setViewportSize({ width: 480, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "test-results/hush-images.png", fullPage: true });
  expect(requests).toEqual([]);
});

for (const action of ["lock", "expire", "cancel-preview", "close-reader"] as const) test(`lazy archived images cannot outlive ${action}`, async () => {
  const source = await geminiSite(); await geminiImages(source);
  const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click(); await expect(page.locator("#preview-content img")).toHaveCount(3);
  let selector = "#preview-content img";
  if (action === "close-reader") {
    await page.getByRole("button", { name: "Encrypt & save" }).click(); await expect(page.locator("#notice")).toContainText("Saved locally");
    await page.locator(".record").click(); selector = "#read-content img";
    await expect(page.locator(selector)).toHaveCount(3);
  }
  const before = await stored(), first = page.locator(selector).first();
  await first.scrollIntoViewIfNeeded(); await expect(first).toHaveAttribute("src", /^data:image\/png;base64,/);
  await first.evaluate(image => (image as HTMLImageElement).decode());
  await page.evaluate(selector => { (window as any).retainedImages = Array.from(document.querySelectorAll(selector)); }, selector);
  if (action === "lock") await page.locator("#lock").click();
  if (action === "cancel-preview") await page.locator("#cancel-save").click();
  if (action === "close-reader") await page.locator("#close-reader").click();
  if (action === "expire") await page.evaluate(() => {
    const expired = Date.now() + 61 * 60_000; Date.now = () => expired;
    // No click/key or expiry timer: the deferred viewport callback must check expiry.
    const pane = document.getElementById("preview-content")!; pane.scrollTop = pane.scrollHeight;
  });
  await expect(page.locator(selector)).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).retainedImages.every((image: HTMLImageElement) => !image.isConnected && !image.hasAttribute("src") && image.onload === null && image.onerror === null))).toBe(true);
  expect(await stored()).toEqual(before);
  if (action === "lock" || action === "expire") await expect(page.locator("#lock-state")).toHaveText("LOCKED");
});

test("large Gemini image captures cross the message ceiling and both authenticated view directions without loss", async () => {
  test.setTimeout(360_000);
  const source = await geminiSite();
  const generated = await source.evaluate(async () => {
    const canvas = document.createElement("canvas"); canvas.width = 1400; canvas.height = 1400;
    const ctx = canvas.getContext("2d")!, pixels = ctx.createImageData(canvas.width, canvas.height);
    let seed = 123456789;
    for (let index = 0; index < pixels.data.length; index++) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      pixels.data[index] = index % 4 === 3 ? 255 : seed & 255;
    }
    ctx.putImageData(pixels, 0, 0);
    const pixel = Array.from(ctx.getImageData(23, 31, 1, 1).data);
    const data = canvas.toDataURL("image/png"), bytes = atob(data.split(",")[1]!).length;
    const count = Math.floor(58 * 1024 * 1024 / bytes);
    const region = document.querySelector("user-query-content .file-preview-container")!;
    region.innerHTML = '<user-query-file-carousel><div class="scrollable-area"><div></div></div></user-query-file-carousel>';
    for (let index = 0; index < count; index++) {
      const card = document.createElement("user-query-file-preview");
      card.innerHTML = '<div class="file-preview-container"><button class="preview-image-button"><img class="preview-image" alt="Uploaded image preview"></button></div>';
      region.querySelector(".scrollable-area > div")!.append(card);
      const image = card.querySelector("img")!; image.src = data; await image.decode();
    }
    return { count, bytes: bytes * count, pixel };
  });
  expect(generated.bytes).toBeGreaterThan(48 * 1024 * 1024); expect(generated.bytes).toBeLessThan(64 * 1024 * 1024);
  let page = await vaultPage(source); await create(page);
  const controller = await vaultPage(source), before = await stored();
  await page.evaluate(() => {
    const original = chrome.runtime.connect.bind(chrome.runtime);
    const stats = { bytes: 0, frames: 0, maximum: 0 }; (window as any).captureFrames = stats;
    chrome.runtime.connect = ((options: chrome.runtime.ConnectInfo) => {
      const port = original(options);
      if (options.name === "HUSH_CAPTURE") port.onMessage.addListener(message => {
        if (message.type === "JSON_BEGIN") stats.bytes = message.bytes;
        if (message.type.startsWith("JSON_")) { stats.frames++; stats.maximum = Math.max(stats.maximum, JSON.stringify(message).length); }
      });
      return port;
    }) as typeof chrome.runtime.connect;
  });
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content img")).toHaveCount(generated.count, { timeout: 90_000 });
  const frames = await page.evaluate(() => (window as any).captureFrames);
  expect(frames.bytes).toBeGreaterThan(64 * 1024 * 1024); expect(frames.frames).toBeGreaterThan(64); expect(frames.maximum).toBeLessThan(8 * 1024 * 1024);
  expect(await stored()).toEqual(before);
  await source.locator("user-query-file-preview").evaluateAll(cards => cards.forEach(card => card.remove()));
  await Promise.all([page.waitForEvent("close", { timeout: 120_000 }), page.getByRole("button", { name: "Return to toolbar popup", exact: true }).click()]);
  await expect.poll(async () => (await popupState(controller))?.ready, { timeout: 90_000 }).toBe(true);
  expect((await popupState(controller))?.locked).toBe("LOCKED"); expect((await popupState(controller))?.preview).toBe(0);
  await popupAction(controller, { fill: { "#passphrase": password }, submit: "#auth-form" });
  const popupImages = () => controller.evaluate(() => chrome.extension.getViews({ type: "popup" })[0]?.document.querySelectorAll("#preview-content img").length ?? 0);
  await expect.poll(popupImages, { timeout: 90_000 }).toBe(generated.count); expect(await stored()).toEqual(before);
  const opened = context.waitForEvent("page"); await popupAction(controller, { click: "#expand" }); page = await opened;
  await expect(page.locator("#auth-submit")).toBeEnabled({ timeout: 90_000 });
  await expect(page.locator("#lock-state")).toHaveText("LOCKED"); await expect(page.locator("#preview-content img")).toHaveCount(0);
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#preview-content img")).toHaveCount(generated.count, { timeout: 90_000 });
  await page.locator("#chat-title").fill("Large image snapshot"); await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator("#notice")).toContainText("Saved locally", { timeout: 90_000 });
  await page.locator(".record").click(); await expect(page.locator("#read-content img")).toHaveCount(generated.count, { timeout: 90_000 });
  const last = page.locator("#read-content img").last(); await last.scrollIntoViewIfNeeded();
  await expect(last).toHaveAttribute("src", /^data:image\/png;base64,/);
  expect(await last.evaluate(async node => {
    const image = node as HTMLImageElement; await image.decode();
    const canvas = document.createElement("canvas"); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    const ctx = canvas.getContext("2d")!; ctx.drawImage(image, 0, 0);
    return { width: image.naturalWidth, height: image.naturalHeight, pixel: Array.from(ctx.getImageData(23, 31, 1, 1).data) };
  })).toEqual({ width: 1400, height: 1400, pixel: generated.pixel });
  await page.locator("#lock").click();
});

test("Gemini image drafts transfer through the actual toolbar popup with independent unlock and no implicit save", async () => {
  const source = await geminiSite(); await geminiImages(source);
  const controller = await vaultPage(source); await create(controller); const before = await stored();
  await openPopup(source, controller);
  await popupAction(controller, { fill: { "#passphrase": password }, submit: "#auth-form" });
  await expect.poll(async () => (await popupState(controller))?.locked).toBe("UNLOCKED");
  await popupAction(controller, { click: "#capture" });
  const imageCount = () => controller.evaluate(() => chrome.extension.getViews({ type: "popup" })[0]?.document.querySelectorAll("#preview-content img").length ?? 0);
  await expect.poll(imageCount).toBe(3);
  const opened = context.waitForEvent("page"); await popupAction(controller, { click: "#expand" });
  const page = await opened; await expect(page.locator("#auth-submit")).toBeEnabled();
  await expect(page.locator("#preview-content img")).toHaveCount(0);
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#preview-content img")).toHaveCount(3); expect(await stored()).toEqual(before);
  await Promise.all([page.waitForEvent("close", { timeout: 20_000 }), page.getByRole("button", { name: "Return to toolbar popup", exact: true }).click()]);
  await expect.poll(async () => (await popupState(controller))?.ready).toBe(true);
  expect(await imageCount()).toBe(0);
  await popupAction(controller, { fill: { "#passphrase": password }, submit: "#auth-form" });
  await expect.poll(imageCount).toBe(3); expect(await stored()).toEqual(before);
  await popupAction(controller, { click: "#lock" }); await expect.poll(imageCount).toBe(0);
});

for (const action of ["lock", "expire", "cancel"] as const) test(`Gemini image encoding cannot revive a preview after ${action}`, async () => {
  const source = await geminiSite(); await geminiImages(source);
  const page = await vaultPage(source); await page.clock.install(); await create(page); const before = await stored();
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)!.id!, source.url());
  await worker.evaluate(async tabId => { await chrome.scripting.executeScript({ target: { tabId }, func: () => {
    const original = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function(callback, type) {
      const canvas = this;
      (globalThis as any).releaseSyntheticImage = () => { HTMLCanvasElement.prototype.toBlob = original; original.call(canvas, callback, type); };
    };
  } }); }, tabId);
  await page.locator("#capture").click();
  await expect.poll(() => worker.evaluate(async tabId => (await chrome.scripting.executeScript({ target: { tabId }, func: () => typeof (globalThis as any).releaseSyntheticImage }))[0]!.result, tabId)).toBe("function");
  if (action === "lock") await page.locator("#lock").click();
  if (action === "expire") await page.clock.fastForward(30 * 60_000 + 1);
  if (action === "cancel") await page.locator("#cancel-capture").click();
  await worker.evaluate(async tabId => { await chrome.scripting.executeScript({ target: { tabId }, func: () => (globalThis as any).releaseSyntheticImage() }); }, tabId);
  await expect(page.locator("#capture-progress")).toBeHidden();
  await expect(page.locator("#preview-content img")).toHaveCount(0);
  expect(await stored()).toEqual(before);
  if (action !== "cancel") await expect(page.locator("#lock-state")).toHaveText("LOCKED");
});

test("Gemini preserves authors, repeated messages and rendered formatting without copying controls", async () => {
  const source = await geminiSite();
  await source.evaluate(() => {
    const root = document.querySelector("infinite-scroller")!;
    const turn = root.querySelector(".conversation-container")!;
    root.append(turn.cloneNode(true));
    for (let i = 0; i < 2; i++) {
      const group = document.createElement("div"); group.className = "conversation-container";
      group.append(turn.querySelector("model-response")!.cloneNode(true)); root.append(group);
    }
  });
  const result = await captureReply(source);
  expect(result.ok).toBe(true);
  expect(result.value.provider).toBe("gemini"); expect(result.value.mode).toBe("temporary");
  expect(result.value.suggestedTitle).toMatch(/^Gemini · /);
  expect(result.value.messages.map((message: { role: string }) => message.role)).toEqual(["user", "assistant", "user", "assistant", "assistant", "assistant"]);
  const [user, assistant] = result.value.messages;
  expect(user.format).toBe("plain"); expect(user.content).toContain("**not bold**");
  expect(user.content).toContain("<script>not executable</script>");
  expect(user.content).toContain(".\n  Keep the indentation.");
  expect(assistant.format).toBe("markdown"); expect(assistant.content).toContain("## Synthetic sample");
  expect(assistant.content).toContain("**formatted**"); expect(assistant.content).toContain("| Category | Value |");
  expect(assistant.content).toContain("```python\ndef check_sample():\n    return True\n```");
  expect(assistant.content).toContain("[Example](https://example.com/)");
  expect(JSON.stringify(result.value.messages)).not.toMatch(/Duplicate synthetic|You said|Gemini said|Copy prompt|Copy code|More options|Unsent synthetic draft/);
  expect(result.value.messages[2]).toEqual(user); expect(result.value.messages[5]).toEqual(assistant);
  expect(await stored()).toEqual({});
});

test("Gemini detects the live toggle and sent-chat header, but not missing, quoted or conflicting mode evidence", async () => {
  const source = await geminiSite();
  expect(await inspectMode(source)).toBe("temporary"); // No toggle after sending.
  await source.evaluate(() => {
    document.querySelector("chat-window-content")!.remove();
    document.body.insertAdjacentHTML("beforeend", '<temp-chat-button><gem-icon-button><button aria-label="Temporary chat"><mat-icon fonticon="gemini_chat_temp"></mat-icon></button></gem-icon-button></temp-chat-button>');
  });
  expect(await inspectMode(source)).toBe("regular");
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  await source.evaluate(() => { document.querySelector("gem-icon-button")!.classList.add("temp-chat-on"); document.querySelector("mat-icon")!.setAttribute("fonticon", "close"); });
  expect(await inspectMode(source)).toBe("temporary");
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
  await source.evaluate(() => { document.querySelector("temp-chat-button")!.remove(); history.replaceState(null, "", "?temporary-chat=true"); });
  expect(await inspectMode(source)).toBe("unknown"); // ChatGPT URL flag is not Gemini consent.
  await source.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<user-query><temp-chat-button><gem-icon-button class="temp-chat-on"><button aria-label="Temporary chat"><mat-icon fonticon="close"></mat-icon></button></gem-icon-button></temp-chat-button></user-query><h1>Temporary Chat</h1>'));
  expect(await inspectMode(source)).toBe("unknown");
  const second = await geminiSite();
  await second.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<temp-chat-button><gem-icon-button><button aria-label="Temporary chat"><mat-icon fonticon="gemini_chat_temp"></mat-icon></button></gem-icon-button></temp-chat-button>'));
  expect(await inspectMode(second)).toBe("unknown");
});

const unsupportedGemini: [string, () => void][] = [
  ["empty turn boundary", () => { document.querySelector("infinite-scroller")!.insertAdjacentHTML("beforeend", '<div class="conversation-container"></div>'); }],
  ["empty unknown reply", () => { document.querySelector("model-response")!.outerHTML = '<unknown-reply><img alt="Unsupported non-text reply"></unknown-reply>'; }],
  ["empty unknown history child", () => { document.querySelector("infinite-scroller")!.insertAdjacentHTML("beforeend", '<unknown-turn><img alt="Unsupported non-text turn"></unknown-turn>'); }],
  ["unrecognized speaker", () => { const node = document.querySelector("model-response")!; node.outerHTML = node.outerHTML.replace(/model-response/g, "unknown-reply"); }],
  ["unknown turn prose", () => { document.querySelector(".conversation-container")!.append("Unknown speaker prose"); }],
  ["unknown history child", () => { document.querySelector("infinite-scroller")!.insertAdjacentHTML("beforeend", "<div>Another unsupported message</div>"); }],
  ["unknown reply content", () => { document.querySelector("model-response-content")!.append("Unsupported reply fragment"); }],
  ["missing reply renderer", () => { document.querySelector(".markdown")!.className = "changed-renderer"; }],
  ["empty loaded message", () => { document.querySelector(".query-text")!.replaceChildren(document.createElement("img")); }],
  ["nested speaker", () => { document.querySelector(".markdown")!.insertAdjacentHTML("beforeend", "<user-query>Ambiguous nested speaker</user-query>"); }],
  ["ambiguous histories", () => { document.querySelector("chat-window-content")!.append(document.querySelector("infinite-scroller")!.cloneNode(true)); }],
];
for (const [name, change] of unsupportedGemini) test(`Gemini fails closed on ${name}`, async () => {
  const source = await geminiSite(); await source.evaluate(change);
  const reply = await captureReply(source);
  expect(reply.ok).toBe(false); expect(reply.error).toContain("No snapshot was saved");
  expect(reply.value).toBeUndefined(); expect(await stored()).toEqual({});
});

test("Gemini refuses streaming identified by the busy and stop controls", async () => {
  const source = await geminiSite();
  await source.evaluate(() => document.querySelector(".markdown")!.setAttribute("aria-busy", "true"));
  expect((await captureReply(source)).error).toContain("still streaming");
  await source.evaluate(() => { document.querySelector(".markdown")!.setAttribute("aria-busy", "false"); document.querySelector(".model-response-label-announcer")!.setAttribute("aria-busy", "true"); });
  expect((await captureReply(source)).error).toContain("still streaming");
  await source.evaluate(() => { document.querySelector(".model-response-label-announcer")!.setAttribute("aria-busy", "false"); document.querySelector("input-container")!.insertAdjacentHTML("beforeend", '<button aria-label="Stop response">Stop</button>'); });
  expect((await captureReply(source)).error).toContain("still streaming");
  await source.evaluate(() => document.querySelector('button[aria-label="Stop response"]')!.remove());
  expect((await captureReply(source)).ok).toBe(true);
});

test("Gemini ignores hidden branches but preserves all visible assistant content blocks", async () => {
  const source = await geminiSite();
  await source.evaluate(() => {
    const root = document.querySelector("infinite-scroller")!;
    const visible = root.querySelector(".conversation-container")!;
    const hidden = visible.cloneNode(true) as HTMLElement; hidden.hidden = true; root.prepend(hidden);
    visible.querySelector("model-response-content")!.insertAdjacentHTML("beforeend", '<message-content><div class="markdown"><p>Second visible block</p></div></message-content>');
    visible.querySelector("user-query")!.insertAdjacentHTML("beforeend", '<div style="display:none">Unrendered duplicate</div>');
  });
  const reply = await captureReply(source);
  expect(reply.ok).toBe(true); expect(reply.value.messages).toHaveLength(2);
  expect(reply.value.messages[1].content).toContain("Second visible block");
  expect(JSON.stringify(reply)).not.toContain("Unrendered duplicate");
});

test("Gemini loaded-only preview saves, locks and reopens with formatting without scrolling or an implicit save", async () => {
  const source = await geminiSite();
  const position = await source.evaluate(() => {
    const root = document.querySelector("infinite-scroller") as HTMLElement;
    root.style.height = "180px"; root.style.overflow = "auto"; root.scrollTop = root.scrollHeight;
    root.scrollTo = () => { throw new Error("Gemini must not use ChatGPT traversal"); };
    return root.scrollTop;
  });
  const page = await vaultPage(source); await create(page); const before = await stored();
  await page.locator("#capture").click(); await expect(page.locator("#save-panel")).toBeVisible();
  await expect(page.locator("#snapshot-info")).toContainText("2 loaded messages from Gemini");
  await expect(page.locator("#preview-content .message-author h3")).toHaveText(["You", "Gemini"]);
  await expect(page.locator("#preview-content .user strong")).toHaveCount(0);
  await expect(page.locator("#preview-content table")).toHaveCount(1);
  await expect(page.locator("#preview-content pre code")).toContainText("    return True");
  expect(await stored()).toEqual(before);
  expect(await source.evaluate(() => document.querySelector("infinite-scroller")!.scrollTop)).toBe(position);
  await page.locator("#chat-title").fill("Gemini archive test");
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator("#notice")).toContainText("Saved locally");
  expect(JSON.stringify(await stored())).not.toContain("My literal input");
  await page.locator("#lock").click(); await expect(page.locator("#read-content")).toBeEmpty();
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await page.locator(".record").filter({ hasText: "Gemini archive test" }).click();
  await expect(page.locator("#reader-meta")).toContainText("Gemini");
  await expect(page.locator("#read-content .message")).toHaveCount(2);
  await expect(page.locator("#read-content pre code")).toContainText("    return True");
  await page.screenshot({ path: "test-results/hush-gemini.png", fullPage: true });
  await expect(source.locator('[contenteditable="true"]')).toHaveText("Unsent synthetic draft");
});

test("Gemini unknown mode requires manual confirmation and reconnection never reloads its source", async () => {
  const source = await geminiSite();
  await source.evaluate(() => { document.querySelector(".temporary-chat-header")!.remove(); document.querySelector("infinite-scroller")!.classList.remove("temporary-chat"); (window as typeof window & { untouched: boolean }).untouched = true; });
  await disconnectSource(source);
  const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click(); await expect(page.locator("#save-panel")).toBeVisible();
  await expect(page.locator("#manual-confirm")).toBeVisible();
  expect(await page.locator("#manual-confirm").evaluate((input: HTMLInputElement) => input.required && !input.checkValidity())).toBe(true);
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  expect(validateVault((await stored()).quietVault).records).toHaveLength(0);
  // Even bypassing native form validation must not bypass consent.
  await page.locator("#save-form").evaluate(form => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  await expect(page.locator("#notice")).toContainText("Confirm manual saving");
  await page.locator("#manual-confirm").check();
  expect(await page.locator("#manual-confirm").evaluate((input: HTMLInputElement) => input.checkValidity())).toBe(true);
  await page.locator("#lock").click();
  expect(validateVault((await stored()).quietVault).records).toHaveLength(0);
  expect(await source.evaluate(() => (window as typeof window & { untouched: boolean }).untouched)).toBe(true);
  await expect(source.locator('[contenteditable="true"]')).toHaveText("Unsent synthetic draft");
});

// All ordinary auth tests replace WebAuthn entirely. The separately labelled
// CDP test uses only a virtual software authenticator in this disposable profile.
async function fakePasskeys(page: Page): Promise<void> { await page.evaluate(installFakePasskeys, fakeJwk); }
async function enrollFakePasskey(page: Page): Promise<void> {
  await fakePasskeys(page); await page.locator("#settings").click();
  await page.getByRole("switch", { name: "Use Touch ID" }).click();
  await page.locator("#touch-passphrase").fill(password);
  await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
  await expect(page.getByRole("switch", { name: "Use Touch ID" })).toHaveAttribute("aria-checked", "true");
  await expect(page.locator("#touch-status")).toContainText("enabled and verified");
  await page.locator("#close-settings").click();
}

test("Settings controls are centered in archive and compact layouts, with a visible Touch ID switch and 30-minute default", async () => {
  const page = await vaultPage();
  for (const compact of [false, true]) {
    if (compact) {
      await page.setViewportSize({ width: 480, height: 900 });
      await page.goto(`chrome-extension://${extensionId}/vault.html`);
      await expect(page.locator("#auth-submit")).toBeEnabled();
    }
    await page.locator("#settings").click();
    await expect(page.locator("#session-duration")).toHaveValue("30");
    await expect(page.locator('#session-duration option[value="30"]')).toHaveText("30 minutes — recommended");
    await expect(page.getByRole("switch", { name: "Use Touch ID" })).toHaveAttribute("aria-checked", "false");
    for (const [icon, control] of [["#settings svg", "#settings"], [".select-chevron", "#session-duration"]]) {
      const graphic = await page.locator(icon!).boundingBox(), bounds = await page.locator(control!).boundingBox();
      expect(graphic).not.toBeNull(); expect(bounds).not.toBeNull();
      expect(Math.abs(graphic!.y + graphic!.height / 2 - bounds!.y - bounds!.height / 2)).toBeLessThan(0.6);
    }
    const gear = await page.locator("#settings svg").boundingBox(), button = await page.locator("#settings").boundingBox();
    expect(Math.abs(gear!.x + gear!.width / 2 - button!.x - button!.width / 2)).toBeLessThan(0.6);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: `test-results/hush-settings-${compact ? "compact" : "archive"}-041.png`, fullPage: true });
  }
  await page.emulateMedia({ colorScheme: "dark" });
  await page.screenshot({ path: "test-results/hush-settings-dark-041.png", fullPage: true });
});

test("Touch ID switch stays off until verified passkey enrollment and can revoke it without a companion", async () => {
  const page = await vaultPage(); await create(page); const before = (await stored()).quietVault;
  await fakePasskeys(page); await page.locator("#settings").click();
  const toggle = page.getByRole("switch", { name: "Use Touch ID" });
  await toggle.focus(); await toggle.press("Space");
  await expect(page.locator("#touch-setup")).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(await page.evaluate(() => window.fakePasskey.requests.length)).toBe(0);
  expect((await stored()).hushPasskey).toBeUndefined();
  await page.locator("#touch-passphrase").fill(password);
  await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => window.fakePasskey.requests.map(item => item.op))).toEqual(["create", "get"]);
  page.once("dialog", dialog => dialog.dismiss()); await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  page.once("dialog", dialog => dialog.accept()); await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await expect(page.locator("#touch-status")).toContainText("Touch ID is off");
  await expect(page.locator("#touch-status")).toContainText("password manager separately");
  expect((await stored()).hushPasskey).toBeNull(); expect((await stored()).quietVault).toEqual(before);
});

test("Settings persist session length without extending the current fixed session or sharing unlocks", async () => {
  const page = await vaultPage(); await page.clock.install();
  await page.locator("#settings").click();
  await expect(page.locator("#session-duration")).toHaveValue("30");
  await page.locator("#session-duration").selectOption("5"); await page.getByRole("button", { name: "Save session length" }).click();
  await expect(page.locator("#notice")).toContainText("next time");
  await page.locator("#close-settings").click(); await create(page);
  await page.locator("#settings").click(); const deadline = await page.locator("#session-status").textContent();
  await page.locator("#session-duration").selectOption("60"); await page.getByRole("button", { name: "Save session length" }).click();
  await expect(page.locator("#session-status")).toHaveText(deadline!);
  await page.locator("#close-settings").click();
  const other = await vaultPage(); await expect(other.locator("#lock-state")).toHaveText("LOCKED");
  await other.locator("#passphrase").fill(password); await other.locator("#auth-submit").click();
  await page.clock.fastForward(4 * 60_000); await page.locator("#search").fill("activity does not renew");
  await page.clock.fastForward(60_001); await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(other.locator("#lock-state")).toHaveText("UNLOCKED");
  expect((await stored()).hushSettings).toEqual({ version: 1, sessionMinutes: 60 });
  await other.locator("#settings").click(); await other.screenshot({ path: "test-results/hush-settings.png", fullPage: true });
});

test("overdue session activity is rejected before capture even when timer callbacks were delayed", async () => {
  const page = await vaultPage(await site()); await create(page); const before = await stored();
  await page.evaluate(() => { const expired = Date.now() + 61 * 60_000; Date.now = () => expired; document.querySelector<HTMLButtonElement>("#capture")!.click(); });
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator("#save-panel")).toBeHidden(); await expect(page.locator("#preview-content")).toBeEmpty();
  await expect(page.locator("#notice")).toContainText("fixed session expired"); expect(await stored()).toEqual(before);
});

test("late decryption cannot restore plaintext after a fixed deadline without a timer callback", async () => {
  const page = await vaultPage(await site()); await create(page); await save(page);
  await page.evaluate(() => {
    const original = crypto.subtle.decrypt.bind(crypto.subtle);
    crypto.subtle.decrypt = ((...args: Parameters<SubtleCrypto["decrypt"]>) => new Promise<ArrayBuffer>((resolve, reject) => {
      (window as typeof window & { releaseDecrypt: () => void }).releaseDecrypt = () => { crypto.subtle.decrypt = original; original(...args).then(resolve, reject); };
    })) as SubtleCrypto["decrypt"];
  });
  await page.locator(".record").click();
  await expect.poll(() => page.evaluate(() => typeof (window as typeof window & { releaseDecrypt?: unknown }).releaseDecrypt)).toBe("function");
  await page.evaluate(() => { const expired = Date.now() + 61 * 60_000; Date.now = () => expired; (window as typeof window & { releaseDecrypt: () => void }).releaseDecrypt(); });
  await expect(page.locator("#lock-state")).toHaveText("LOCKED"); await expect(page.locator("#read-content")).toBeEmpty();
});

test("Touch ID setup needs the passphrase, stores only a wrapped key, and uses the chosen fixed duration", async () => {
  const page = await vaultPage(await site()); await page.clock.install(); await create(page); await save(page); const before = (await stored()).quietVault;
  await fakePasskeys(page); await page.locator("#settings").click(); await page.locator("#touch-toggle").click();
  await expect(page.locator("#touch-setup")).toBeVisible();
  await page.locator("#touch-passphrase").fill("wrong passphrase"); await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
  await expect(page.locator("#notice")).toContainText("incorrect");
  expect(await page.evaluate(() => window.fakePasskey.requests.length)).toBe(0);
  await page.locator("#touch-passphrase").fill(password); await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
  await expect(page.locator("#touch-toggle")).toHaveAttribute("aria-checked", "true"); await expect(page.locator("#touch-passphrase")).toHaveValue("");
  await page.locator("#session-duration").selectOption("5"); await page.getByRole("button", { name: "Save session length" }).click();
  await expect(page.locator("#notice")).toContainText("Session length saved"); await page.locator("#close-settings").click();
  const state = await stored(); expect(state.quietVault).toEqual(before);
  expect(state.hushPasskey).toMatchObject({ version: 1, method: "webauthn-prf", ciphertext: expect.any(String) });
  expect(state.hushTouchId).toBeUndefined();
  expect(JSON.stringify(state)).not.toContain(password); expect(JSON.stringify(state)).not.toContain(Buffer.alloc(32, 7).toString("base64"));
  await page.locator("#lock").click(); await page.locator("#touch-unlock").click(); await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  await page.locator(".record").click(); await expect(page.locator("#read-content")).toContainText(secret);
  await page.clock.fastForward(4 * 60_000); await page.locator("#search").fill("still not renewable");
  await page.clock.fastForward(60_001); await expect(page.locator("#lock-state")).toHaveText("LOCKED"); await expect(page.locator("#read-content")).toBeEmpty();
});

test("Touch ID cancellation or an unavailable passkey leaves passphrase unlock working", async () => {
  const page = await vaultPage(); await create(page); await enrollFakePasskey(page); await page.locator("#lock").click();
  for (const mode of ["cancel", "missing", "no_prf", "wrong_secret", "bad_signature"]) {
    await page.evaluate(mode => { window.fakePasskey.mode = mode; }, mode);
    await page.locator("#touch-unlock").click(); await expect(page.locator("#auth-submit")).toBeEnabled();
    await expect(page.locator("#notice")).toBeVisible(); await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  }
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click(); await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
});

test("Touch ID settings revocation aborts pending replies and locks only passkey-unlocked views", async () => {
  const first = await vaultPage(); await create(first); await enrollFakePasskey(first);
  const second = await vaultPage(); await fakePasskeys(second); await second.locator("#touch-unlock").click(); await expect(second.locator("#lock-state")).toHaveText("UNLOCKED");
  const third = await vaultPage(); await fakePasskeys(third);
  await third.evaluate(() => { window.fakePasskey.mode = "hold"; });
  await third.locator("#touch-unlock").click();
  await expect.poll(() => third.evaluate(() => !!window.fakePasskey.release)).toBe(true);
  await first.locator("#settings").click(); first.once("dialog", dialog => dialog.accept()); await first.getByRole("switch", { name: "Use Touch ID" }).click();
  await expect(second.locator("#lock-state")).toHaveText("LOCKED");
  await third.evaluate(async () => { window.fakePasskey.mode = "ok"; await window.fakePasskey.release!(); });
  await expect(third.locator("#auth-submit")).toBeEnabled(); await expect(third.locator("#lock-state")).toHaveText("LOCKED");
  await expect(first.locator("#lock-state")).toHaveText("UNLOCKED"); expect((await stored()).hushPasskey).toBeNull();
});

test("replacing a different vault revokes existing view keys and pending Touch ID requests", async () => {
  const first = await vaultPage(); await create(first); await enrollFakePasskey(first);
  const second = await vaultPage(); await fakePasskeys(second);
  await second.evaluate(() => { window.fakePasskey.mode = "hold"; });
  await second.locator("#touch-unlock").click();
  await expect.poll(() => second.evaluate(() => !!window.fakePasskey.release)).toBe(true);
  const replacement = (await createEncryptedVault("a different synthetic vault passphrase")).vault;
  await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), replacement);
  await expect(first.locator("#lock-state")).toHaveText("LOCKED");
  await second.evaluate(async () => { window.fakePasskey.mode = "ok"; await window.fakePasskey.release!(); });
  await expect(second.locator("#lock-state")).toHaveText("LOCKED"); await expect(second.locator("#touch-unlock")).toBeHidden();
});

test("turning off Touch ID from its own session locks it and explains manual passkey cleanup", async () => {
  const page = await vaultPage(); await create(page); await enrollFakePasskey(page); await page.locator("#lock").click();
  await page.locator("#touch-unlock").click(); await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  await page.evaluate(() => { window.fakePasskey.mode = "missing"; });
  await page.locator("#settings").click(); page.once("dialog", dialog => dialog.accept()); await page.getByRole("switch", { name: "Use Touch ID" }).click();
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator("#touch-status")).toContainText("password manager separately");
  expect((await stored()).hushPasskey).toBeNull();
});

test("replacing the key check with the same salt revokes already unlocked views", async () => {
  const page = await vaultPage(); await create(page);
  const current = validateVault((await stored()).quietVault);
  const other = (await createEncryptedVault("another synthetic password")).vault;
  await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), { ...current, check: other.check, revision: crypto.randomUUID() });
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
});

// Actual toolbar popup authentication is covered in popup-auth.spec.ts, with
// virtual authenticators attached before target execution (no real OS prompts).

for (const mode of ["no_prf", "wrong_secret", "missing", "cancel"]) {
  test(`passkey setup stays Off after ${mode}, preserves the vault, and never automatically retries creation`, async () => {
    const page = await vaultPage(); await create(page); const before = (await stored()).quietVault;
    await fakePasskeys(page); await page.evaluate(mode => { window.fakePasskey.mode = mode; }, mode);
    await page.locator("#settings").click(); await page.locator("#touch-toggle").click();
    await page.locator("#touch-passphrase").fill(password); await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
    await expect(page.locator("#notice")).toBeVisible(); await expect(page.locator("#touch-toggle")).toBeEnabled();
    await expect(page.locator("#touch-toggle")).toHaveAttribute("aria-checked", "false");
    await expect(page.locator("#touch-status")).toContainText("unused passkey");
    expect(await page.evaluate(() => window.fakePasskey.requests.filter(item => item.op === "create").length)).toBe(1);
    expect((await stored()).hushPasskey).toBeUndefined(); expect((await stored()).quietVault).toEqual(before);
    await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  });
}

test("passkey setup verifies a get-only PRF provider with two fresh assertions", async () => {
  const page = await vaultPage(); await create(page); await fakePasskeys(page);
  await page.evaluate(() => { window.fakePasskey.mode = "get_only"; });
  await page.locator("#settings").click(); await page.locator("#touch-toggle").click();
  await page.locator("#touch-passphrase").fill(password); await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
  await expect(page.locator("#touch-toggle")).toHaveAttribute("aria-checked", "true");
  expect(await page.evaluate(() => window.fakePasskey.requests.map(item => item.op))).toEqual(["create", "get", "get"]);
});

for (const stop of ["cancel", "close settings", "lock", "expiry"]) {
  test(`passkey enrollment cannot complete after ${stop} even with a late provider result`, async () => {
    const page = await vaultPage(); await create(page); const before = (await stored()).quietVault;
    await fakePasskeys(page); await page.evaluate(() => { window.fakePasskey.mode = "hold_get"; });
    await page.locator("#settings").click(); await page.locator("#touch-toggle").click();
    await page.locator("#touch-passphrase").fill(password); await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
    await expect.poll(() => page.evaluate(() => !!window.fakePasskey.release)).toBe(true);
    await expect(page.locator("#touch-toggle")).toHaveAttribute("aria-checked", "false");
    expect((await stored()).hushPasskey).toBeUndefined();
    if (stop === "expiry") await page.evaluate(() => { const now = Date.now() + 31 * 60_000; Date.now = () => now; document.dispatchEvent(new Event("visibilitychange")); });
    else await page.locator(stop === "cancel" ? "#cancel-touch" : stop === "lock" ? "#lock" : "#close-settings").click();
    await page.evaluate(async () => { window.fakePasskey.mode = "ok"; await window.fakePasskey.release!(); });
    await expect(page.locator("#auth-submit")).toBeEnabled();
    expect((await stored()).hushPasskey).toBeUndefined(); expect((await stored()).quietVault).toEqual(before);
    expect(await page.evaluate(() => window.fakePasskey.outputs.every(value => value.every(byte => byte === 0)))).toBe(true);
    await expect(page.locator("#lock-state")).toHaveText(stop === "lock" || stop === "expiry" ? "LOCKED" : "UNLOCKED");
  });
}

test("passkey unlock can be cancelled from a locked view and late replies never revive it", async () => {
  const page = await vaultPage(); await create(page); await enrollFakePasskey(page); await page.locator("#lock").click();
  await page.evaluate(() => { window.fakePasskey.mode = "hold"; });
  await page.locator("#touch-unlock").click(); await expect(page.locator("#cancel-touch")).toBeVisible();
  await page.locator("#cancel-touch").click(); await expect(page.locator("#auth-submit")).toBeEnabled();
  await page.evaluate(async () => { window.fakePasskey.mode = "ok"; await window.fakePasskey.release!(); });
  await expect(page.locator("#lock-state")).toHaveText("LOCKED"); await expect(page.locator("#notice")).toContainText("cancelled");
});

test("a nonresponsive passkey provider times out without locking out passphrase recovery", async () => {
  const page = await vaultPage(); await page.clock.install(); await create(page); await enrollFakePasskey(page); await page.locator("#lock").click();
  await page.evaluate(() => { window.fakePasskey.mode = "hold"; });
  await page.locator("#touch-unlock").click(); await expect.poll(() => page.evaluate(() => !!window.fakePasskey.release)).toBe(true);
  await page.clock.fastForward(120_001); await expect(page.locator("#auth-submit")).toBeEnabled();
  await expect(page.locator("#notice")).toContainText("timed out");
  await page.evaluate(async () => { window.fakePasskey.mode = "ok"; await window.fakePasskey.release!(); });
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click(); await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
});

test("competing passkey setup aborts the older attempt instead of replacing the completed enrollment", async () => {
  const first = await vaultPage(); await create(first); await fakePasskeys(first);
  await first.evaluate(() => { window.fakePasskey.mode = "hold_get"; });
  await first.locator("#settings").click(); await first.locator("#touch-toggle").click();
  await first.locator("#touch-passphrase").fill(password); await first.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
  await expect.poll(() => first.evaluate(() => !!window.fakePasskey.release)).toBe(true);
  const second = await vaultPage(); await second.locator("#passphrase").fill(password); await second.locator("#auth-submit").click();
  await expect(second.locator("#lock-state")).toHaveText("UNLOCKED"); await enrollFakePasskey(second);
  const completed = (await stored()).hushPasskey;
  await first.evaluate(async () => { window.fakePasskey.mode = "ok"; await window.fakePasskey.release!(); });
  await expect(first.locator("#touch-toggle")).toBeEnabled(); expect((await stored()).hushPasskey).toEqual(completed);
  await expect(first.locator("#touch-toggle")).toHaveAttribute("aria-checked", "true");
  await expect(first.locator("#touch-status")).toContainText("unused passkey");
  await expect(first.locator("#lock-state")).toHaveText("UNLOCKED");
});

test("same-ID passkey metadata changes revoke passkey sessions but not passphrase sessions", async () => {
  const first = await vaultPage(); await create(first); await enrollFakePasskey(first);
  const second = await vaultPage(); await fakePasskeys(second); await second.locator("#touch-unlock").click(); await expect(second.locator("#lock-state")).toHaveText("UNLOCKED");
  await worker.evaluate(async () => {
    const hushPasskey = (await chrome.storage.local.get("hushPasskey")).hushPasskey as { salt: string };
    hushPasskey.salt = btoa(String.fromCharCode(...new Uint8Array(32).fill(4)));
    await chrome.storage.local.set({ hushPasskey });
  });
  await expect(second.locator("#lock-state")).toHaveText("LOCKED"); await expect(first.locator("#lock-state")).toHaveText("UNLOCKED");
  await expect(first.locator("#touch-status")).toContainText("settings changed");
  await expect(first.locator("#touch-status")).not.toContainText("enabled and verified");
});

test("legacy companion metadata is untouched and never presented as browser passkey enrollment", async () => {
  await worker.evaluate(() => chrome.storage.local.set({ hushTouchId: { legacy: "do not reuse" }, hushSettings: { version: 1, sessionMinutes: 60 } }));
  const page = await vaultPage(); await create(page); await page.locator("#settings").click();
  await expect(page.locator("#session-duration")).toHaveValue("60");
  await expect(page.locator("#touch-toggle")).toHaveAttribute("aria-checked", "false");
  await expect(page.locator("#check-companion")).toHaveCount(0);
  expect((await stored()).hushTouchId).toEqual({ legacy: "do not reuse" });
  const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
  expect(manifest.optional_permissions).toBeUndefined(); expect(manifest.permissions).toEqual(["storage", "scripting", "unlimitedStorage"]);
});

test("browser WebAuthn and PRF unlock the actual Hush origin with a CDP virtual authenticator, not real Touch ID", async () => {
  const page = await vaultPage(await site()); await create(page); await save(page); const before = (await stored()).quietVault;
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true, hasPrf: true, hasHmacSecret: true,
  } });
  try {
    await page.evaluate(() => { Object.defineProperty(navigator, "credentials", { configurable: true, value: (window as typeof window & { testRealCredentials: CredentialsContainer }).testRealCredentials }); });
    await page.locator("#settings").click(); await page.locator("#touch-toggle").click();
    await page.locator("#touch-passphrase").fill(password); await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
    await expect(page.locator("#touch-toggle")).toHaveAttribute("aria-checked", "true");
    await expect(page.locator("#touch-status")).toContainText("enabled and verified");
    expect((await stored()).quietVault).toEqual(before);
    // Reload ONLY this synthetic Hush page. The safety init script cancels its
    // automatic attempt; restore the virtual-only API and explicitly retry.
    await page.reload(); await expect(page.locator("#auth-submit")).toBeEnabled();
    await expect(page.locator("#lock-state")).toHaveText("LOCKED");
    await page.evaluate(() => { Object.defineProperty(navigator, "credentials", { configurable: true, value: (window as typeof window & { testRealCredentials: CredentialsContainer }).testRealCredentials }); });
    await page.locator("#touch-unlock").click(); await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
    await page.locator(".record").click(); await expect(page.locator("#read-content")).toContainText(secret);
    await page.locator("#settings").click(); await page.screenshot({ path: "test-results/hush-passkey-050.png", fullPage: true });
  } finally { await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId }); await cdp.detach(); }
});

test.beforeAll(async () => {
  profile = await mkdtemp(join(tmpdir(), "hush-browser-"));
  const extension = resolve("dist");
  context = await chromium.launchPersistentContext(profile, {
    headless: true, channel: "chromium", viewport: { width: 1100, height: 820 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  await context.route("https://**/*", route => {
    const url = new URL(route.request().url());
    return route.fulfill({ contentType: "text/html", body: fixture(url.hostname, url.searchParams.get("mode") ?? "temporary") });
  });
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  extensionId = new URL(worker.url()).host;
  // Command-line loading bypasses the initial developer-mode check, but a real
  // reload does not. Enable developer mode for unpacked-extension reload tests.
  const extensions = await context.newPage();
  await extensions.goto("chrome://extensions/");
  const developerMode = extensions.locator("extensions-toolbar #devMode");
  if (await developerMode.getAttribute("aria-checked") !== "true") await developerMode.click();
  await expect(developerMode).toHaveAttribute("aria-checked", "true");
  await extensions.close();
});
test.beforeEach(async () => {
  for (const page of context.pages()) await page.close();
  await worker.evaluate(() => chrome.storage.local.clear());
});
test.afterAll(async () => {
  await context?.close();
  if (profile) await rm(profile, { recursive: true, force: true });
});

test("encrypted vaults above the browser message ceiling read, rename, reopen and restore through bounded transfers", async () => {
  test.setTimeout(300_000);
  const created = await createEncryptedVault(password);
  let large = created.vault;
  const image = syntheticImage(1400, 1400, { noise: true });
  for (let index = 0; index < 9; index++) large = await addConversation(large, created.key, `Large synthetic ${index}`, {
    version: 3, sourceUrl: "https://gemini.google.com/app", messages: [{ role: "user", content: "Synthetic large-vault image", format: "plain", attachments: [image] }],
  });
  const bytes = Buffer.byteLength(JSON.stringify(large));
  expect(bytes).toBeGreaterThan(112 * 1024 * 1024); expect(bytes).toBeLessThan(128 * 1024 * 1024);
  // Seed in bounded CDP calls; production reads and mutations below use Hush's ports.
  await worker.evaluate(base => { (globalThis as any).largeSyntheticVault = base; }, { ...large, records: [] });
  for (const record of large.records) await worker.evaluate(record => { (globalThis as any).largeSyntheticVault.records.push(record); }, record);
  await worker.evaluate(async () => {
    await chrome.storage.local.set({ quietVault: (globalThis as any).largeSyntheticVault }); delete (globalThis as any).largeSyntheticVault;
  });
  const state = () => worker.evaluate(async () => {
    const value = (await chrome.storage.local.get("quietVault")).quietVault as { records: any[] };
    return Promise.all(value.records.map(async (record: any) => ({ meta: record.meta, iv: record.sealed.iv,
      hash: Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(record.sealed.ciphertext)))).join(",") })));
  });
  const before = await state();
  let page = await vaultPage(undefined, 60_000);
  await expect(page.locator(".record")).toHaveCount(0);
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  // Authentication is header-only. The near-capacity archive crosses the port
  // ONCE afterwards, independently of authentication/capture readiness.
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED", { timeout: 60_000 });
  await expect(page.locator(".record")).toHaveCount(9, { timeout: 60_000 });
  await page.locator(".record").first().click(); await expect(page.locator("#read-content img")).toHaveCount(1);
  await page.getByRole("button", { name: "Rename", exact: true }).click(); await page.locator("#rename-title").fill("Large renamed snapshot");
  await page.getByRole("button", { name: "Save title", exact: true }).click();
  await expect(page.locator("#notice")).toContainText("Transcript renamed", { timeout: 60_000 });
  const after = await state(); expect(after.slice(1)).toEqual(before.slice(1));
  expect(after[0]!.meta.id).toBe(before[0]!.meta.id); expect(after[0]!.hash).not.toBe(before[0]!.hash);
  await page.close(); page = await vaultPage(undefined, 60_000);
  await expect(page.locator(".record")).toHaveCount(0);
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED", { timeout: 60_000 });
  await page.locator(".record").first().click(); await expect(page.locator("#reader-title")).toHaveText("Large renamed snapshot");
  const downloadEvent = page.waitForEvent("download"); await page.locator("#export").click();
  const backupPath = (await (await downloadEvent).path())!;
  await page.locator("#restore").click(); await page.locator("#backup-file").setInputFiles(backupPath);
  await page.locator("#backup-password").fill(password); await page.locator("#replace-confirm").check();
  await page.getByRole("button", { name: "Verify & restore" }).click();
  await expect(page.locator("#notice")).toContainText("Backup verified and restored", { timeout: 60_000 });
  expect(await state()).toEqual(after);
});

for (const provider of ["ChatGPT", "Claude", "Gemini"] as const) test(`${provider} capture progress explains only that provider's collection behavior`, async () => {
  const source = provider === "Gemini" ? await geminiSite() : await site(provider === "Claude" ? "claude.ai" : "chatgpt.com");
  const page = await vaultPage(source); await create(page);
  const before = await stored();
  await expect(page.locator("#capture-guidance")).not.toContainText("ChatGPT");
  await page.evaluate(() => {
    const progress = document.querySelector<HTMLElement>("#capture-progress")!;
    const samples: string[] = [];
    const observer = new MutationObserver(() => {
      if (!progress.hidden) samples.push(document.querySelector("#capture-guidance")!.textContent!);
    });
    observer.observe(progress, { attributes: true, childList: true, characterData: true, subtree: true });
    (window as any).captureGuidanceProbe = { samples, observer };
  });
  await page.locator("#capture").click();
  await expect(page.locator("#save-panel")).toBeVisible();
  const samples: string[] = await page.evaluate(() => {
    const probe = (window as any).captureGuidanceProbe;
    probe.observer.disconnect(); return probe.samples;
  });
  expect(samples.length).toBeGreaterThan(0);
  const collection = provider === "ChatGPT"
    ? "Hush will scroll through ChatGPT, then return to your position. "
    : `Hush will capture only the messages already loaded in ${provider}. It won’t scroll or load earlier history. `;
  for (const sample of samples) expect(sample).toBe(`${collection}Please don’t scroll or type in the chat during capture. Nothing is saved yet.`);
  await expect(page.locator("#capture-progress")).toBeHidden();
  expect(await stored()).toEqual(before);
});

test("capture started at the end collects and verifies virtualized ChatGPT history without dropping repeated messages", async () => {
  test.setTimeout(90_000);
  const source = await virtualChat();
  const oldSnapshot = await captureReply(source);
  expect(oldSnapshot.ok).toBe(true);
  expect(oldSnapshot.value.messages.length).toBeLessThan(36); // Reproduces the one-shot omission.
  const before = await source.locator("#history").evaluate(el => el.scrollTop);
  const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#capture-progress")).toBeVisible();
  await expect(page.locator("#preview-content .message")).toHaveCount(36, { timeout: 60_000 });
  await expect(page.locator("#snapshot-info")).toContainText("top-to-bottom pass");
  await expect(page.locator("#preview-content .message.user").nth(4)).toContainText("A legitimately repeated question");
  await expect(page.locator("#preview-content .message.user").nth(5)).toContainText("A legitimately repeated question");
  await expect(page.locator("#preview-content .message.assistant p")).toHaveText(Array.from({ length: 18 }, (_, i) => `Reply ${i}`));
  expect(await source.locator("#history").evaluate(el => el.scrollTop)).toBe(before);
  expect((await stored()).quietVault).toMatchObject({ records: [] });
  await page.locator("#chat-title").fill("All loaded history");
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator("#notice")).toContainText("Saved locally");
  await page.locator(".record").click();
  await expect(page.locator("#read-content .message")).toHaveCount(36);
  await expect(page.locator("#read-content pre code").last()).toHaveText("  const index = 17;\n");
});

test("cancelling or locking a long capture discards it and restores the chat position", async () => {
  const source = await virtualChat(); const page = await vaultPage(source); await create(page);
  const before = await source.locator("#history").evaluate(el => el.scrollTop);
  for (const action of ["cancel-capture", "lock"]) {
    await page.locator("#capture").click();
    await expect(page.locator("#capture-status")).toContainText("Collecting earlier");
    await page.locator(`#${action}`).click();
    await expect(page.locator("#capture-progress")).toBeHidden();
    await expect.poll(() => source.locator("#history").evaluate(el => el.scrollTop)).toBe(before);
    await expect(page.locator("#save-panel")).toBeHidden();
    await expect(page.locator("#preview-content")).toHaveText("");
    expect((await stored()).quietVault).toMatchObject({ records: [] });
  }
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
});

test("remounted messages without stable identities fail instead of merging identical text", async () => {
  const source = await virtualChat(false); const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#notice")).toContainText("continuous message order", { timeout: 15_000 });
  await expect(page.locator("#save-panel")).toBeHidden();
  expect((await stored()).quietVault).toMatchObject({ records: [] });
});

test("navigation during collection cancels without scrolling the new conversation", async () => {
  const source = await virtualChat(); const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#capture-status")).toContainText("Collecting earlier");
  await source.evaluate(() => { history.pushState(null, "", "/c/a-different-chat?temporary-chat=true"); document.querySelector("#history")!.scrollTop = 0; });
  await expect(page.locator("#notice")).toContainText("conversation changed");
  await expect(page.locator("#save-panel")).toBeHidden();
  expect(await source.locator("#history").evaluate(el => el.scrollTop)).toBe(0);
  expect((await stored()).quietVault).toMatchObject({ records: [] });
});

test("closing a capturing vault aborts traversal, and closing its source cannot leave a savable preview", async () => {
  const source = await virtualChat(); let page = await vaultPage(source); await create(page);
  const before = await source.locator("#history").evaluate(el => el.scrollTop);
  await page.locator("#capture").click();
  await expect(page.locator("#capture-status")).toContainText("Collecting earlier");
  await page.close();
  await expect.poll(() => source.locator("#history").evaluate(el => el.scrollTop)).toBe(before);
  page = await vaultPage(source); await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await page.locator("#capture").click();
  await expect(page.locator("#capture-status")).toContainText("Collecting earlier");
  await source.close();
  await expect(page.locator("#notice")).toContainText("disconnected");
  await expect(page.locator("#save-panel")).toBeHidden();
  expect((await stored()).quietVault).toMatchObject({ records: [] });
});

test("a second capture cannot steal the first job and using the chat cancels the active job", async () => {
  const source = await virtualChat(); const first = await vaultPage(source); await create(first);
  const second = await vaultPage(source); await second.locator("#passphrase").fill(password); await second.locator("#auth-submit").click();
  await first.locator("#capture").click();
  await expect(first.locator("#capture-status")).toContainText("Collecting earlier");
  await second.locator("#capture").click();
  await expect(second.locator("#notice")).toContainText("Another capture");
  await expect(second.locator("#save-panel")).toBeHidden();
  await expect(first.locator("#capture-progress")).toBeVisible();
  await source.bringToFront(); await source.locator("#history").hover(); await source.mouse.wheel(0, 50);
  await expect(first.locator("#notice")).toContainText("chat was used");
  await expect(first.locator("#save-panel")).toBeHidden();
  expect((await stored()).quietVault).toMatchObject({ records: [] });
});

test("the native toolbar popup expands and returns with an encrypted unsaved preview, not a separate window", async () => {
  const source = await site(); const controller = await vaultPage(source); await create(controller);
  const windows = await worker.evaluate(async () => (await chrome.windows.getAll()).length);
  const tabs = await worker.evaluate(async () => (await chrome.tabs.query({})).length);
  const before = await stored();
  await openPopup(source, controller);
  expect(await worker.evaluate(async () => (await chrome.windows.getAll()).length)).toBe(windows);
  expect(await worker.evaluate(async () => (await chrome.tabs.query({})).length)).toBe(tabs);
  expect((await popupState(controller))?.width).toBeGreaterThanOrEqual(450);
  expect((await popupState(controller))?.width).toBeLessThanOrEqual(500);
  expect((await popupState(controller))?.locked).toBe("LOCKED");
  await popupAction(controller, { fill: { "#passphrase": password }, submit: "#auth-form" });
  await expect.poll(async () => (await popupState(controller))?.locked).toBe("UNLOCKED");
  await popupAction(controller, { click: "#capture" });
  await expect.poll(async () => (await popupState(controller))?.preview).toBe(2);
  await popupAction(controller, { fill: { "#chat-title": "Unsaved across views" } });
  const opened = context.waitForEvent("page");
  await popupAction(controller, { click: "#expand" });
  const page = await opened;
  await expect(page.locator("#auth-submit")).toBeEnabled();
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator("#preview-content")).toHaveText("");
  await page.locator("#passphrase").fill("wrong password"); await page.locator("#auth-submit").click();
  await expect(page.locator("#notice")).toContainText("passphrase is incorrect");
  await expect(page.locator("#preview-content")).toHaveText("");
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#chat-title")).toHaveValue("Unsaved across views");
  await expect(page.locator("#preview-content .message")).toHaveCount(2);
  expect(await stored()).toEqual(before);
  // Closing is success here. Subscribe before clicking instead of racing a DOM
  // read against the source view closing after the destination acknowledges it.
  await Promise.all([
    page.waitForEvent("close", { timeout: 20_000 }),
    page.getByRole("button", { name: "Return to toolbar popup", exact: true }).click(),
  ]);
  await expect.poll(async () => (await popupState(controller))?.ready).toBe(true);
  expect((await popupState(controller))?.locked).toBe("LOCKED");
  expect((await popupState(controller))?.preview).toBe(0);
  await popupAction(controller, { fill: { "#passphrase": password }, submit: "#auth-form" });
  await expect.poll(async () => (await popupState(controller))?.title).toBe("Unsaved across views");
  expect((await popupState(controller))?.preview).toBe(2);
  expect(await stored()).toEqual(before);
  expect(await worker.evaluate(async () => (await chrome.windows.getAll()).length)).toBe(windows);
  await popupAction(controller, { submit: "#save-form" });
  await expect.poll(async () => (await popupState(controller))?.notice).toContain("Saved locally");
  expect(validateVault((await stored()).quietVault).records).toHaveLength(1);
  // CDP mouse dispatch to the page does not reliably dismiss native browser UI.
  // Close the real popup window and verify a newly created context is locked.
  await controller.evaluate(() => chrome.extension.getViews({ type: "popup" })[0]!.close());
  await expect.poll(() => popupState(controller)).toBeNull();
  await openPopup(source, controller);
  expect((await popupState(controller))?.locked).toBe("LOCKED");
  expect((await popupState(controller))?.preview).toBe(0);
});

test("a closed source or failed toolbar opening keeps the original tab and unsaved draft", async () => {
  const source = await site(); const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content .message")).toHaveCount(2);
  await page.locator("#chat-title").fill("Keep this draft");
  await worker.evaluate(() => {
    const scope = globalThis as typeof globalThis & { originalOpenPopup?: typeof chrome.action.openPopup };
    scope.originalOpenPopup = chrome.action.openPopup;
    chrome.action.openPopup = (() => Promise.reject(new Error("Synthetic popup failure"))) as typeof chrome.action.openPopup;
  });
  try {
    await page.locator("#expand").click();
    await expect(page.locator("#notice")).toContainText("Synthetic popup failure");
    await expect(page.locator("#chat-title")).toHaveValue("Keep this draft");
    await expect(page.locator("#preview-content .message")).toHaveCount(2);
    await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  } finally {
    await worker.evaluate(() => {
      const scope = globalThis as typeof globalThis & { originalOpenPopup?: typeof chrome.action.openPopup };
      chrome.action.openPopup = scope.originalOpenPopup!; delete scope.originalOpenPopup;
    });
  }
  await source.close();
  await page.locator("#expand").click();
  await expect(page.locator("#notice")).toContainText("source chat is closed");
  await expect(page.locator("#chat-title")).toHaveValue("Keep this draft");
  await expect(page.locator("#preview-content .message")).toHaveCount(2);
  expect((await stored()).quietVault).toMatchObject({ records: [] });
});

test("locking during handoff encryption prevents a late view opening or preview transfer", async () => {
  const source = await site(); const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click(); await expect(page.locator("#preview-content .message")).toHaveCount(2);
  const before = await stored();
  const count = await worker.evaluate(async () => (await chrome.tabs.query({})).length);
  await page.evaluate(() => {
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    crypto.subtle.encrypt = ((...args: Parameters<SubtleCrypto["encrypt"]>) => new Promise<ArrayBuffer>((resolve, reject) => {
      (globalThis as typeof globalThis & { releaseHandoff?: () => Promise<void> }).releaseHandoff = () => { crypto.subtle.encrypt = original; return original(...args).then(resolve, reject); };
    })) as SubtleCrypto["encrypt"];
  });
  await page.locator("#expand").click();
  await page.locator("#lock").click();
  await page.evaluate(() => (globalThis as typeof globalThis & { releaseHandoff: () => Promise<void> }).releaseHandoff());
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator("#preview-content")).toHaveText("");
  expect(await worker.evaluate(async () => (await chrome.tabs.query({})).length)).toBe(count);
  expect(await stored()).toEqual(before);
});

test("a toolbar handoff restores selection, rename draft, search and confirmation without decrypting the archived body", async () => {
  const source = await site("claude.ai", "regular"); const controller = await vaultPage(source); await create(controller);
  await save(controller, "Keep this conversation", true);
  const page = await vaultPage(source); await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await page.locator(".record").click();
  await page.locator("#rename-record").click(); await page.locator("#rename-title").fill("Not renamed yet");
  await page.locator("#capture").click(); await expect(page.locator("#preview-content .message")).toHaveCount(2);
  await page.locator("#chat-title").fill("Not saved yet"); await page.locator("#manual-confirm").check();
  await page.locator("#search").fill("Keep this");
  const before = await stored();
  await page.locator("#expand").click();
  await expect.poll(() => page.isClosed()).toBe(true);
  await expect.poll(async () => (await popupState(controller))?.ready).toBe(true);
  expect((await popupState(controller))?.preview).toBe(0); expect((await popupState(controller))?.reader).toBe(0);
  await popupAction(controller, { fill: { "#passphrase": password }, submit: "#auth-form" });
  await expect.poll(async () => (await popupState(controller))?.title).toBe("Not saved yet");
  const restored = await popupState(controller);
  expect(restored).toMatchObject({ preview: 2, reader: 0, manualConfirmed: true, renameTitle: "Not renamed yet", search: "Keep this" });
  expect(await stored()).toEqual(before);
});

test("compact header keeps ordered SVG controls and distinct lock states across themes and view sizes", async () => {
  const initial = await vaultPage(); await create(initial); await initial.close();
  for (const layout of [{ name: "popup", full: false, width: 480 }, { name: "archive", full: true, width: 1280 }, { name: "narrow", full: true, width: 360 }]) {
    for (const colorScheme of ["light", "dark"] as const) {
      const page = await context.newPage(); await page.setViewportSize({ width: layout.width, height: 850 });
      await page.emulateMedia({ colorScheme });
      await page.goto(`chrome-extension://${extensionId}/vault.html${layout.full ? "?view=full" : ""}`);
      await expect(page.locator("#auth-submit")).toBeEnabled();
      await expect(page.locator("#lock-state")).toHaveText("LOCKED");
      await expect(page.getByRole("button", { name: "Vault locked", exact: true })).toBeDisabled();
      await expect(page.locator(".identity p")).toHaveCount(0);
      expect(await page.locator(".header-actions button").evaluateAll(nodes => nodes.map(node => node.id))).toEqual(["expand", "settings", "lock"]);
      await expect(page.locator("#expand svg, #settings svg, #lock svg")).toHaveCount(3);
      await expect(page.locator("#view-arrow")).toHaveAttribute("d", layout.full ? "M17 7 7 17M7 7v10h10" : "M7 17 17 7M7 7h10v10");
      const controls = await page.locator(".header-actions button").evaluateAll(nodes => nodes.map(node => {
        const box = node.getBoundingClientRect(), icon = node.querySelector("svg")!.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height, dx: icon.x + icon.width / 2 - box.x - box.width / 2, dy: icon.y + icon.height / 2 - box.y - box.height / 2 };
      }));
      for (const control of controls) {
        expect(control.y).toBe(controls[0]!.y); expect(control.width).toBe(36); expect(control.height).toBe(36);
        expect(Math.abs(control.dx)).toBeLessThan(1); expect(Math.abs(control.dy)).toBeLessThan(1);
      }
      expect(controls[0]!.x).toBeLessThan(controls[1]!.x); expect(controls[1]!.x).toBeLessThan(controls[2]!.x);
      const lockedColor = await page.locator("#lock").evaluate(node => getComputedStyle(node).color);
      await page.screenshot({ path: `test-results/hush-ux-${layout.name}-${colorScheme}-locked.png`, fullPage: true });
      await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
      await expect(page.locator("body")).toHaveAttribute("data-lock-state", "unlocked");
      await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
      await expect(page.getByRole("button", { name: "Lock", exact: true })).toBeEnabled();
      expect(await page.locator("#lock").evaluate(node => getComputedStyle(node).color)).not.toBe(lockedColor);
      await expect(page.locator("#lock-shackle")).toHaveAttribute("d", "M8 10V7a4 4 0 0 1 7.5-2");
      const identity = (await page.locator(".identity").boundingBox())!;
      const actions = (await page.locator(".header-actions").boundingBox())!;
      expect(identity.x + identity.width).toBeLessThanOrEqual(actions.x);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: `test-results/hush-ux-${layout.name}-${colorScheme}-unlocked.png`, fullPage: true });
      await page.locator("#lock").click();
      await expect(page.locator("body")).toHaveAttribute("data-lock-state", "locked");
      await expect(page.locator("#lock-state")).toHaveText("LOCKED");
      expect(await page.locator("#lock").evaluate(node => getComputedStyle(node).color)).toBe(lockedColor);
      await page.close();
    }
  }
});

test("conversation rows integrate equal-height delete controls and preserve long titles and save feedback", async () => {
  const source = await site();
  const created = await createEncryptedVault(password);
  let saved = created.vault;
  const titles = ["Notes on orbital mechanics", "A much longer synthetic title that spans several lines without pushing Delete outside its conversation card", "Repeated observations"];
  for (const title of titles) saved = await addConversation(saved, created.key, title, { version: 1, sourceUrl: source.url(), messages: [{ role: "user", content: "Synthetic layout fixture" }] });
  await worker.evaluate(value => chrome.storage.local.set({ quietVault: value }), saved);
  const page = await vaultPage(source); await page.setViewportSize({ width: 480, height: 850 });
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  await expect(page.locator("#source-title svg")).toBeVisible();
  await expect(page.locator("#source-title")).toHaveText("ChatGPT to Your device");
  await expect(page.locator(".record-row")).toHaveCount(3);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    for (const width of [480, 1280, 360]) {
      await page.setViewportSize({ width, height: 850 });
      const rows = await page.locator(".record-row").evaluateAll(nodes => nodes.map(node => {
        const row = node.getBoundingClientRect(), record = node.querySelector(".record")!.getBoundingClientRect(), remove = node.querySelector(".delete-conversation")!.getBoundingClientRect();
        return { height: row.height, recordHeight: record.height, deleteHeight: remove.height, top: record.y - remove.y, right: remove.right - row.right };
      }));
      expect(rows).toHaveLength(3);
      for (const row of rows) { expect(row.height).toBe(90); expect(row.recordHeight).toBe(row.deleteHeight); expect(row.top).toBe(0); expect(row.right).toBeLessThanOrEqual(0); }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: `test-results/hush-ux-records-${width}-${colorScheme}.png`, fullPage: true });
    }
  }
  await page.setViewportSize({ width: 480, height: 850 });
  await expect(page.locator(".record").filter({ hasText: titles[1] })).toHaveAttribute("title", titles[1]!);
  await page.locator(".record").filter({ hasText: titles[1] }).click();
  await expect(page.locator("#reader-title")).toHaveText(titles[1]!);
  await page.locator("#close-reader").click();
  const before = await stored(); page.once("dialog", dialog => dialog.dismiss());
  await page.getByRole("button", { name: `Delete conversation: ${titles[1]}`, exact: true }).click();
  expect(await stored()).toEqual(before);
  await page.locator("#search").fill("no-such-title");
  await expect(page.locator("#empty small")).toHaveText("Try a different title or provider.");
  await page.locator("#search").fill("");
  await save(page, "New synthetic capture");
  await expect(page.locator("#notice")).toHaveText("Saved locally · Titles & contents encrypted.");
  const notice = (await page.locator("#notice").boundingBox())!;
  expect(notice.height).toBeLessThan(40);
  await page.screenshot({ path: "test-results/hush-ux-saved.png", fullPage: true });
  await page.locator("#lock").click();
  await expect(page.locator(".delete-conversation")).toHaveCount(0);
  await expect(page.locator("#search")).toBeDisabled();
});

test("lock branding and helpful copy match across temporary ChatGPT and Claude chats", async () => {
  for (const host of ["chatgpt.com", "claude.ai"]) {
    const source = await site(host);
    await expect(source.locator("#quiet-vault-button")).toBeVisible();
    // Read the actual page-button path, including its closed shadow tree. The
    // synthetic provider fixture has no other SVGs; no source text is captured.
    const cdp = await context.newCDPSession(source);
    const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
    const nodes = [root]; let lockPath: string | null = null;
    while (nodes.length) {
      const node = nodes.pop()!;
      const index = node.attributes?.indexOf("d") ?? -1;
      if (node.localName === "path" && index >= 0) lockPath = node.attributes![index + 1]!;
      nodes.push(...(node.children ?? []), ...(node.shadowRoots ?? []));
    }
    await cdp.detach();
    expect(lockPath).not.toBeNull();
    const page = await vaultPage(source);
    await page.setViewportSize({ width: 480, height: 850 });
    await expect(page.locator(".mark")).toHaveText("");
    await expect(page.locator(".mark svg")).toBeVisible();
    await expect(page.locator(".mark svg path")).toHaveAttribute("d", lockPath!);
    await expect(page.locator("#source-title")).toHaveText(`${host === "claude.ai" ? "Claude" : "ChatGPT"} to Your device`);
    await expect(page.locator("#source-title svg")).toBeVisible();
    await expect(page.locator("#source-status")).toHaveText("Temporary chat detected.");
    if (host === "chatgpt.com") {
      await expect(page.locator("#auth-description")).toHaveText("Choose a passphrase. Titles and messages are encrypted on this device.");
      await create(page); await page.locator("#lock").click();
    }
    await expect(page.locator("#auth-title")).toHaveText("Unlock your vault");
    await expect(page.locator("#auth-description")).toHaveText("Enter your passphrase to save or open a conversation.");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (host === "chatgpt.com") {
      await page.emulateMedia({ colorScheme: "light" });
      await page.screenshot({ path: "test-results/hush-lock-light.png", fullPage: true });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.screenshot({ path: "test-results/hush-lock-dark.png", fullPage: true });
    }
    await page.close(); await source.close();
  }
});

test("URL gate, active-state detection, safe placement, and SPA mode changes", async () => {
  const page = await site();
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  const button = await page.locator("#quiet-vault-button").boundingBox();
  const composer = await page.locator("#composer").boundingBox();
  expect(button!.y + button!.height).toBeLessThan(composer!.y);
  await page.locator("#mode").evaluate(element => element.setAttribute("aria-pressed", "false"));
  await expect(page.locator("#quiet-vault-button")).toHaveCount(0); // Fake active control inside message must not count.
  await page.locator("#mode").evaluate(element => { element.removeAttribute("aria-pressed"); });
  await expect(page.locator("#quiet-vault-button")).toHaveCount(0);
  await page.evaluate(() => { history.pushState({}, "", "/chat/another"); document.getElementById("mode")!.setAttribute("aria-pressed", "true"); });
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  await page.locator("#mode").evaluate(element => { element.firstChild!.nodeValue = "Normal chat"; });
  await expect(page.locator("#quiet-vault-button")).toHaveCount(0);
  await page.locator("#mode").evaluate(element => { element.firstChild!.nodeValue = "Temporary chat"; });
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  const alias = await site("chat.openai.com");
  await expect(alias.locator("#quiet-vault-button")).toBeVisible();
  const claude = await site("claude.ai");
  await expect(claude.locator("#quiet-vault-button")).toBeVisible();
  await claude.locator("#mode").evaluate(element => element.setAttribute("aria-label", "Use incognito"));
  await expect(claude.locator("#quiet-vault-button")).toHaveCount(0);
  for (const host of ["example.test", "chatgpt.com.evil.test", "openai.com", "sub.claude.ai"]) {
    const outside = await site(host);
    await outside.waitForLoadState("load");
    await expect(outside.locator("#quiet-vault-button")).toHaveCount(0);
  }
  expect(await stored()).toEqual({}); // Detection never autosaves.
});

test("the toolbar action is disabled outside the supported chat origins", async () => {
  const source = await site();
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)?.id, source.url());
  expect(tabId).toBeDefined();
  await expect.poll(() => worker.evaluate(id => chrome.action.isEnabled(id), tabId)).toBe(true);
  await source.goto("https://example.test/not-a-chat");
  await expect.poll(() => worker.evaluate(id => chrome.action.isEnabled(id), tabId)).toBe(false);
});

test("the page lock restores the original configured popup and source window argument", async () => {
  const source = await site(); const controller = await vaultPage(source);
  const tab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)!, source.url());
  const counts = await worker.evaluate(async () => ({ windows: (await chrome.windows.getAll()).length, tabs: (await chrome.tabs.query({})).length }));
  await worker.evaluate(tabId => {
    const scope = globalThis as typeof globalThis & { originalOpenPopup?: typeof chrome.action.openPopup; launchOptions?: unknown[]; launchConfiguration?: unknown[] };
    scope.originalOpenPopup = chrome.action.openPopup; scope.launchOptions = []; scope.launchConfiguration = [];
    chrome.action.openPopup = (async (options?: chrome.action.OpenPopupOptions) => {
      scope.launchOptions!.push(options ?? null);
      scope.launchConfiguration!.push({ enabled: await chrome.action.isEnabled(tabId), popup: await chrome.action.getPopup({ tabId }) });
      return scope.originalOpenPopup!(options);
    }) as typeof chrome.action.openPopup;
  }, tab.id!);
  try {
    await openPopup(source, controller);
    const launch = await worker.evaluate(() => {
      const scope = globalThis as typeof globalThis & { launchOptions: unknown[]; launchConfiguration: unknown[] };
      return { options: scope.launchOptions, configuration: scope.launchConfiguration };
    });
    expect(launch.options).toEqual([{ windowId: tab.windowId }]);
    expect(launch.configuration).toEqual([{ enabled: true, popup: `chrome-extension://${extensionId}/vault.html?sourceTab=${tab.id}` }]);
    expect(await worker.evaluate(async () => ({ windows: (await chrome.windows.getAll()).length, tabs: (await chrome.tabs.query({})).length }))).toEqual(counts);
    await expect.poll(async () => (await pageLockControl(source, "launch-status"))?.visible).toBe(false);
  } finally {
    await worker.evaluate(() => {
      const scope = globalThis as typeof globalThis & { originalOpenPopup?: typeof chrome.action.openPopup; launchOptions?: unknown[]; launchConfiguration?: unknown[] };
      chrome.action.openPopup = scope.originalOpenPopup!; delete scope.originalOpenPopup; delete scope.launchOptions; delete scope.launchConfiguration;
    });
  }
});

test("the original page-lock fallback opens one archive tab on popup rejection without changing the chat or vault", async () => {
  const source = await site(); const controller = await vaultPage(source); await create(controller);
  await save(controller, "Preserve this record");
  await controller.locator("#capture").click();
  await expect(controller.locator("#preview-content .message")).toHaveCount(2);
  await controller.locator("#chat-title").fill("Keep this other draft");
  await source.locator("textarea").fill("Unsent source draft");
  await source.evaluate(() => { (globalThis as typeof globalThis & { notReloaded?: boolean }).notReloaded = true; });
  const before = await stored(); const url = source.url();
  const tab = await worker.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)!, url);
  const counts = await worker.evaluate(async () => ({ windows: (await chrome.windows.getAll()).length, tabs: (await chrome.tabs.query({})).length }));
  await worker.evaluate(() => {
    const scope = globalThis as typeof globalThis & { originalOpenPopup?: typeof chrome.action.openPopup; launchOptions?: unknown[] };
    scope.originalOpenPopup = chrome.action.openPopup; scope.launchOptions = [];
    chrome.action.openPopup = ((options?: chrome.action.OpenPopupOptions) => {
      scope.launchOptions!.push(options ?? null);
      return Promise.reject(new Error("Failed to open popup."));
    }) as typeof chrome.action.openPopup;
  });
  try {
    await source.bringToFront();
    const opened = context.waitForEvent("page", { timeout: 5000 });
    await pageLockControl(source, "open-popup", true);
    const archive = await opened;
    await expect(archive.locator("#auth-submit")).toBeEnabled();
    await expect(archive.locator("#lock-state")).toHaveText("LOCKED");
    await expect(archive.locator(".record")).toHaveCount(0);
    await expect(archive.locator("#search")).toBeDisabled();
    expect(new URL(archive.url()).searchParams.get("sourceTab")).toBe(String(tab.id));
    expect(new URL(archive.url()).searchParams.get("view")).toBe("full");
    expect(await worker.evaluate(() => (globalThis as typeof globalThis & { launchOptions: unknown[] }).launchOptions)).toEqual([{ windowId: tab.windowId }]);
    expect(await worker.evaluate(async () => ({ windows: (await chrome.windows.getAll()).length, tabs: (await chrome.tabs.query({})).length }))).toEqual({ windows: counts.windows, tabs: counts.tabs + 1 });
    await expect.poll(async () => (await pageLockControl(source, "launch-status"))?.visible).toBe(false);
    expect(await stored()).toEqual(before); expect(source.url()).toBe(url);
    expect(await source.evaluate(() => (globalThis as typeof globalThis & { notReloaded?: boolean }).notReloaded)).toBe(true);
    await expect(source.locator("textarea")).toHaveValue("Unsent source draft");
    await expect(controller.locator("#chat-title")).toHaveValue("Keep this other draft");
    await expect(controller.locator("#preview-content .message")).toHaveCount(2);
    await expect(controller.locator("#lock-state")).toHaveText("UNLOCKED");
    await archive.locator("#passphrase").fill(password); await archive.locator("#auth-submit").click();
    await expect(archive.locator(".record strong")).toHaveText("Preserve this record");
    expect(await stored()).toEqual(before);
  } finally {
    await worker.evaluate(() => {
      const scope = globalThis as typeof globalThis & { originalOpenPopup?: typeof chrome.action.openPopup; launchOptions?: unknown[] };
      chrome.action.openPopup = scope.originalOpenPopup!; delete scope.originalOpenPopup; delete scope.launchOptions;
    });
  }
});

test("a page-lock failure of both original opening paths remains visible and retryable", async () => {
  const source = await site(); const controller = await vaultPage(source); await create(controller);
  const before = await stored();
  const counts = await worker.evaluate(async () => ({ windows: (await chrome.windows.getAll()).length, tabs: (await chrome.tabs.query({})).length }));
  await worker.evaluate(() => {
    const scope = globalThis as typeof globalThis & { originalOpenPopup?: typeof chrome.action.openPopup; originalTabsCreate?: typeof chrome.tabs.create };
    scope.originalOpenPopup = chrome.action.openPopup; scope.originalTabsCreate = chrome.tabs.create;
    chrome.action.openPopup = (() => Promise.reject(new Error("Failed to open popup."))) as typeof chrome.action.openPopup;
    chrome.tabs.create = (() => Promise.reject(new Error("Synthetic archive opening failure"))) as typeof chrome.tabs.create;
  });
  try {
    await source.bringToFront(); await pageLockControl(source, "open-popup", true);
    await expect.poll(async () => (await pageLockControl(source, "launch-status"))?.html).toContain("Synthetic archive opening failure");
    expect((await pageLockControl(source, "launch-status"))?.visible).toBe(true);
    expect(await stored()).toEqual(before);
    expect(await worker.evaluate(async () => ({ windows: (await chrome.windows.getAll()).length, tabs: (await chrome.tabs.query({})).length }))).toEqual(counts);
    await source.screenshot({ path: "test-results/hush-launch-error.png" });
  } finally {
    await worker.evaluate(() => {
      const scope = globalThis as typeof globalThis & { originalOpenPopup?: typeof chrome.action.openPopup; originalTabsCreate?: typeof chrome.tabs.create };
      chrome.action.openPopup = scope.originalOpenPopup!; chrome.tabs.create = scope.originalTabsCreate!;
      delete scope.originalOpenPopup; delete scope.originalTabsCreate;
    });
  }
  await pageLockControl(source, "retry-popup", true);
  await expect.poll(async () => (await popupState(controller))?.ready).toBe(true);
  await expect.poll(async () => (await pageLockControl(source, "launch-status"))?.visible).toBe(false);
  expect(await stored()).toEqual(before);
});

test("the page button opens the vault, can be dismissed, and stays hidden until navigation", async () => {
  const source = await site();
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  const rail = (await source.locator("#quiet-vault-button").boundingBox())!;
  await source.mouse.click(rail.x + 18, rail.y + 18);
  // Native extension popups are not ordinary Playwright Page targets. Ask Chrome
  // for authoritative extension contexts. A separate tab/window is not a popup.
  await expect.poll(async () => worker.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ["POPUP"] }))
      .map(view => view.documentUrl).filter(url => url?.includes("/vault.html?")),
  )).toEqual(expect.arrayContaining([expect.stringContaining("sourceTab=")]));
  await source.bringToFront();
  await source.mouse.click(20, 20); // Dismiss the browser's native popup.
  await source.mouse.click(rail.x + rail.width - 9, rail.y + 18);
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  await source.locator("#mode").evaluate(element => element.setAttribute("aria-pressed", "false"));
  await source.locator("#mode").evaluate(element => element.setAttribute("aria-pressed", "true"));
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  await source.evaluate(() => { history.pushState({}, "", "/chat/new"); document.querySelector("header")!.append(document.createElement("span")); });
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
});

test("hidden controls are not mode evidence, but ChatGPT's URL flag is sufficient", async () => {
  const page = await site();
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  await page.locator("#mode").evaluate(element => (element as HTMLElement).style.visibility = "hidden");
  await expect(page.locator("#quiet-vault-button")).toHaveCount(0);
  await page.evaluate(() => {
    history.pushState({}, "", "/?temporary-chat=true");
    const mode = document.getElementById("mode")!;
    mode.style.visibility = "visible";
    mode.setAttribute("aria-pressed", "false");
  });
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  await page.evaluate(() => { history.replaceState({}, "", "/"); });
  await expect(page.locator("#quiet-vault-button")).toHaveCount(0);
});

test("the active Temporary Chat heading shows the lock on new and existing ChatGPT chats", async () => {
  for (const path of ["/", "/c/existing-conversation"]) {
    const source = await site("chatgpt.com", "regular");
    await source.evaluate(path => {
      history.replaceState({}, "", path); // No temporary-chat URL flag.
      document.querySelector("main")!.insertAdjacentHTML("afterbegin", '<h1 id="active-mode">Temporary Chat</h1>');
    }, path);
    // A leftover/off entry toggle must not override the visible active heading.
    await expect(source.locator("#mode")).toHaveAttribute("aria-pressed", "false");
    await expect(source.locator("#quiet-vault-button")).toBeVisible();
    const page = await vaultPage(source);
    await expect(page.locator("#source-status")).toHaveText("Temporary chat detected.");
    await source.evaluate(() => {
      document.querySelector("main")!.insertAdjacentHTML("beforeend", '<div data-message-author-role="user">Another sent message</div><div data-message-author-role="assistant">Another answer</div>');
      history.replaceState({}, "", "/c/after-send-without-flag");
      document.getElementById("active-mode")!.outerHTML = '<div role="heading" aria-level="1" id="active-mode">Temporary Chat</div>';
    });
    await expect(source.locator("#quiet-vault-button")).toBeVisible();
    await source.locator("#active-mode").evaluate(element => { element.textContent = "ChatGPT"; });
    await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
    await page.close(); await source.close();
  }
});

test("Temporary Chat headings in messages, menus, navigation, editors, or hidden UI do not count", async () => {
  const source = await site("chatgpt.com", "regular");
  await source.evaluate(() => {
    document.querySelector("main")!.insertAdjacentHTML("beforeend", '<article><h1>Temporary Chat</h1></article><section data-testid="conversation-turn-unrecognized"><h2>Temporary Chat</h2></section><div class="prose"><h3>Temporary Chat</h3></div><div contenteditable="true"><div role="heading">Temporary Chat</div></div><div hidden><h1>Temporary Chat</h1></div><div style="opacity:0"><h1>Temporary Chat</h1></div>');
    document.body.insertAdjacentHTML("beforeend", '<aside><h1>Temporary Chat</h1></aside><nav><h1>Temporary Chat</h1></nav><div role="menu"><h1>Temporary Chat</h1></div><div role="dialog"><h1>Temporary Chat</h1></div><button><h1>Temporary Chat</h1></button>');
  });
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  const page = await vaultPage(source);
  await expect(page.locator("#source-status")).toContainText("Temporary mode is not confirmed");
  expect(await stored()).toEqual({});
});

test("ChatGPT's URL flag survives changed controls and does not latch after removal", async () => {
  const page = await site();
  await page.evaluate(() => {
    document.querySelector("header")!.innerHTML = '<nav><button id="mode" aria-label="Temporary chat"><span>Temporary</span></button></nav>';
  });
  await expect(page.locator("#quiet-vault-button")).toHaveCount(0);
  await page.evaluate(() => { history.pushState({}, "", "/?temporary-chat=true"); });
  await expect(page.locator("#quiet-vault-button")).toBeVisible(); // Background tab update, even with no DOM mutation.
  await page.locator("header").evaluate(element => { (element as HTMLElement).style.opacity = "0"; });
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  await page.locator("header").evaluate(element => { (element as HTMLElement).style.opacity = "1"; });
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  await page.locator("#mode").evaluate(element => element.setAttribute("aria-pressed", "false"));
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  await page.evaluate(() => {
    document.getElementById("mode")!.remove();
    document.querySelector(".markdown")!.insertAdjacentHTML("beforeend", '<header><span>Temporary</span></header>');
  });
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  await page.evaluate(() => { history.replaceState({}, "", "/c/regular-chat"); });
  await expect(page.locator("#quiet-vault-button")).toHaveCount(0);
  expect(await stored()).toEqual({});
});

test("ChatGPT exit-action title is not masked by its generic accessible label", async () => {
  const page = await site();
  await page.locator("#mode").evaluate(element => {
    element.removeAttribute("aria-pressed");
    element.setAttribute("aria-label", "Temporary chat");
    element.setAttribute("title", "Turn off temporary chat");
    element.textContent = "Temporary";
  });
  await expect(page.locator("#quiet-vault-button")).toBeVisible();
  await page.locator("#mode").evaluate(element => element.setAttribute("title", "Start temporary chat"));
  await expect(page.locator("#quiet-vault-button")).toHaveCount(0);
});

test("missing receivers reconnect on inspect and capture without reloading the conversation", async () => {
  const source = await site();
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  await source.evaluate(() => { document.body.dataset.survived = "same-document"; });
  await source.locator("#composer").fill("keep my unsent draft");
  await disconnectSource(source);
  const page = await vaultPage(source);
  await expect(page.locator("#source-status")).toHaveText("Temporary chat detected.");
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
  await expect(source.locator("body")).toHaveAttribute("data-survived", "same-document");
  await expect(source.locator("#composer")).toHaveValue("keep my unsent draft");
  expect(await stored()).toEqual({});
  await create(page);
  await disconnectSource(source);
  await save(page, "Recovered capture");
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
  await expect(source.locator("body")).toHaveAttribute("data-survived", "same-document");
  await expect(source.locator("#composer")).toHaveValue("keep my unsent draft");
});

test("reinjection replaces listeners and preserves the dismissed button", async () => {
  const source = await site();
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  const reinject = () => worker.evaluate(async url => {
    const tabId = (await chrome.tabs.query({})).find(tab => tab.url === url)!.id!;
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  }, source.url());
  await Promise.all([reinject(), reinject(), reinject()]);
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
  const rail = (await source.locator("#quiet-vault-button").boundingBox())!;
  await source.mouse.click(rail.x + rail.width - 9, rail.y + 18);
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  await reinject();
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  await source.evaluate(() => { history.pushState({}, "", "/chat/new"); document.querySelector("header")!.append(document.createElement("span")); });
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
});

test("reconnecting retires a pre-upgrade button whose old observer has no teardown hook", async () => {
  const source = await site();
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  await disconnectSource(source);
  // Model 0.1.0's surviving closure: it recreates a removed host, but leaves a
  // connected host alone. It cannot participate in the new singleton cleanup.
  await source.evaluate(() => {
    let host: HTMLDivElement | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      timer = null;
      if (document.getElementById("mode")!.getAttribute("aria-pressed") !== "true") { host?.remove(); host = null; return; }
      if (host?.isConnected) return;
      host = document.createElement("div"); host.id = "quiet-vault-button";
      host.dataset.legacyTest = "true"; host.textContent = "Obsolete Hush button";
      document.documentElement.append(host);
    };
    new MutationObserver(() => { if (timer === null) timer = setTimeout(refresh, 180); })
      .observe(document.documentElement, { subtree: true, childList: true, attributes: true });
    refresh();
  });
  const page = await vaultPage(source);
  await expect(page.locator("#source-status")).toHaveText("Temporary chat detected.");
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
  await expect(source.locator('[data-legacy-test="true"]')).toHaveAttribute("id", "hush-retired-button");
  await expect(source.locator('[data-legacy-test="true"]')).toBeHidden();
  await source.locator("#mode").evaluate(element => element.setAttribute("aria-pressed", "false"));
  await expect(source.locator('[data-legacy-test="true"]')).toHaveCount(0);
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  await source.locator("#mode").evaluate(element => element.setAttribute("aria-pressed", "true"));
  await expect(source.locator('[data-legacy-test="true"]')).toHaveAttribute("id", "hush-retired-button");
  await expect(source.locator('[data-legacy-test="true"]')).toBeHidden();
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
});

test("permission failures show an actionable retry instead of a raw connection error", async () => {
  const source = await site();
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  await disconnectSource(source);
  await worker.evaluate(() => {
    const scope = globalThis as typeof globalThis & { originalExecuteScript?: typeof chrome.scripting.executeScript };
    scope.originalExecuteScript = chrome.scripting.executeScript;
    chrome.scripting.executeScript = (() => Promise.reject(new Error("Cannot access contents of url"))) as typeof chrome.scripting.executeScript;
  });
  let page: Page;
  try {
    page = await vaultPage(source);
    await expect(page.locator("#source-status")).toContainText("allow Hush access to this site");
    await expect(page.locator("#source-status")).not.toContainText("Receiving end does not exist");
    await expect(page.locator("#reconnect")).toBeVisible();
    await create(page);
    await expect(page.locator("#capture")).toBeDisabled();
  } finally {
    await worker.evaluate(() => {
      const scope = globalThis as typeof globalThis & { originalExecuteScript?: typeof chrome.scripting.executeScript };
      chrome.scripting.executeScript = scope.originalExecuteScript!;
      delete scope.originalExecuteScript;
    });
  }
  await page!.locator("#reconnect").click();
  await expect(page!.locator("#source-status")).toHaveText("Temporary chat detected.");
  await expect(page!.locator("#reconnect")).toBeHidden();
  await save(page!, "After retry");
});

test("reloading Hush reconnects existing tabs and preserves the vault without page reload", async () => {
  const source = await site();
  const page = await vaultPage(source);
  await create(page); await save(page, "Survives extension reload");
  const before = await stored();
  await page.close();
  await source.evaluate(() => { document.body.dataset.survived = "same-document"; });
  await source.locator("#composer").fill("draft survives extension reload");
  const nextWorker = context.waitForEvent("serviceworker", next => next !== worker);
  await worker.evaluate(() => chrome.runtime.reload()).catch(() => undefined); // The old execution context may close first.
  worker = await nextWorker;
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
  const reopened = await vaultPage(source);
  await expect(reopened.locator("#source-status")).toHaveText("Temporary chat detected.");
  await expect(source.locator("#quiet-vault-button")).toHaveCount(1);
  await expect(source.locator("body")).toHaveAttribute("data-survived", "same-document");
  await expect(source.locator("#composer")).toHaveValue("draft survives extension reload");
  expect(await stored()).toEqual(before);
  await expect(reopened.locator("#lock-state")).toHaveText("LOCKED");
  await expect(reopened.locator(".record")).toHaveCount(0);
  await expect(reopened.locator("#search")).toBeDisabled();
  await reopened.locator("#passphrase").fill(password); await reopened.locator("#auth-submit").click();
  await expect(reopened.locator(".record")).toContainText("Survives extension reload");
  expect(await stored()).toEqual(before);
});

test("ChatGPT keeps the lock after first send with an unchanged temporary URL and user-bubble markup", async () => {
  const source = await context.newPage();
  await source.goto("https://chatgpt.com/?temporary-chat=true");
  await source.evaluate(() => {
    const main = document.querySelector("main")!;
    main.innerHTML = '<form><textarea id="composer" aria-label="Message"></textarea><button type="submit">Send diagnostic message</button></form>';
    main.querySelector("form")!.addEventListener("submit", event => {
      event.preventDefault();
      // Deliberately leave the URL unchanged. This tests the DOM-gated removal,
      // not an unverified theory that ChatGPT drops the query flag after sending.
      document.querySelector("header")!.replaceChildren();
      // Exercise the user-bubble hierarchy with synthetic text and identifiers.
      // No guessed assistant markup and no legacy roles/articles/markdown classes.
      main.innerHTML = '<div data-talvt-turn-state="complete"><div class="flex flex-col gap-3"><div style="display:contents"><div class="group/user-message" data-chatgpt-search-unit-key="synthetic" data-chatgpt-search-message-ids="synthetic"><div data-content-search-unit-key="synthetic"><div class="group/user-message"><div data-user-message-bubble><div class="flex flex-col items-end"><div class="text-size-chat"><div data-search-result-target><div><div class="text-size-chat whitespace-pre-wrap" dir="auto">Synthetic first message</div></div></div></div></div></div></div></div></div></div></div></div>';
    });
  });
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  await source.locator("#composer").fill("Synthetic first message");
  await source.getByRole("button", { name: "Send diagnostic message" }).click();
  await expect(source.locator("[data-user-message-bubble]")).toBeVisible();
  await expect(source.locator('[data-message-author-role], [data-turn], [data-testid^="conversation-turn-"], article, .markdown, .prose')).toHaveCount(0);
  await expect.poll(async () => {
    const inspection = await worker.evaluate(async url => {
      const tab = (await chrome.tabs.query({})).find(tab => tab.url === url)!;
      return chrome.tabs.sendMessage(tab.id!, { type: "INSPECT_CHAT" }, { frameId: 0 });
    }, source.url());
    return {
      flag: new URL(source.url()).searchParams.get("temporary-chat"),
      detectedMode: inspection.value.mode,
      lockCount: await source.locator("#quiet-vault-button").count(),
    };
  }).toEqual({ flag: "true", detectedMode: "temporary", lockCount: 1 });
  expect(await stored()).toEqual({});
});

test("capture recognizes the ChatGPT user-message-bubble hierarchy", async () => {
  const source = await site();
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  await source.evaluate(() => {
    // Exercise nested wrappers using synthetic text/IDs. Presence-only markers
    // stay empty so capture cannot accidentally depend on fabricated values.
    document.querySelector("main")!.innerHTML = '<div data-talvt-turn-state><div class="flex flex-col gap-3"><div style="display:contents"><div class="group/user-message" data-chatgpt-search-unit-key="synthetic" data-chatgpt-search-message-ids="synthetic"><div data-content-search-unit-key="synthetic"><div class="group/user-message"><div data-user-message-bubble><div class="flex flex-col items-end"><div class="relative text-size-chat"><div data-search-result-target><div><div class="text-size-chat whitespace-pre-wrap" dir="auto">Readable synthetic message</div></div></div></div></div></div></div></div></div></div></div></div>';
  });
  const evidence = await source.evaluate(() => {
    const bubble = document.querySelector("[data-user-message-bubble]")!;
    return {
      oldSelectorMatches: document.querySelectorAll('[data-message-author-role="user"], [data-message-author-role="assistant"], article[data-testid^="conversation-turn-"], [data-turn="user"], [data-turn="assistant"]').length,
      userBubbles: document.querySelectorAll("[data-user-message-bubble]").length,
      turnContainers: document.querySelectorAll("[data-talvt-turn-state]").length,
      visible: !!bubble.getClientRects().length && getComputedStyle(bubble).visibility === "visible",
      textCharacters: bubble.textContent!.trim().length,
    };
  });
  expect(evidence).toEqual({ oldSelectorMatches: 0, userBubbles: 1, turnContainers: 1, visible: true, textCharacters: 26 });
  const reply = await worker.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url === url)!;
    return chrome.tabs.sendMessage(tab.id!, { type: "CAPTURE_CHAT" }, { frameId: 0 });
  }, source.url());
  console.log("Capture diagnosis:", JSON.stringify({ ...evidence, reply }));
  expect(await stored()).toEqual({});
  expect(reply).toMatchObject({ ok: true, value: { messages: [{ role: "user", content: "Readable synthetic message" }] } });
});

test("DIL replies capture both authors, word spans, paragraphs, and headings through save and reopen", async () => {
  const source = await dilSite();
  await expect(source.locator('[data-message-author-role], [data-turn], article, .markdown, .prose')).toHaveCount(0);
  const reply = await captureReply(source);
  expect(reply).toMatchObject({ ok: true, value: { version: 2, mode: "temporary", messages: [
    { role: "user", format: "plain", content: "**literal user text**\n  keep indentation" },
    { role: "assistant", format: "markdown", content: "Words stay together.\n\nSecond paragraph.\n\n## Observed heading\n\nLast paragraph." },
  ] } });
  expect(reply.value.messages).toHaveLength(2);
  expect(await stored()).toEqual({});
  const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content .message-author h3")).toHaveText(["You", "ChatGPT"]);
  await expect(page.locator("#preview-content .message.user .message-content")).toHaveText("**literal user text**\n  keep indentation");
  await expect(page.locator("#preview-content .message.assistant p")).toHaveText(["Words stay together.", "Second paragraph.", "Last paragraph."]);
  await expect(page.locator("#preview-content .message.assistant h2")).toHaveText("Observed heading");
  await expect(page.locator("#preview-content")).not.toContainText("Synthetic speaker label");
  await expect(page.locator("#preview-content")).not.toContainText("Hidden duplicate prose");
  await page.locator("#chat-title").fill("Inspected DIL layout");
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator("#notice")).toContainText("Saved locally");
  expect(JSON.stringify(await stored())).not.toContain("Words stay together");
  await page.close();
  const reopened = await vaultPage(source);
  await reopened.locator("#passphrase").fill(password); await reopened.locator("#auth-submit").click();
  await expect(reopened.locator("#lock-state")).toHaveText("UNLOCKED");
  await reopened.locator(".record").click();
  await expect(reopened.locator("#read-content .message-author h3")).toHaveText(["You", "ChatGPT"]);
  await expect(reopened.locator("#read-content .message.assistant h2")).toHaveText("Observed heading");
  await expect(reopened.locator("#read-content .message.assistant p")).toHaveText(["Words stay together.", "Second paragraph.", "Last paragraph."]);
});

test("DIL boundaries preserve all blocks, DOM order, and consecutive assistant messages without hidden copies", async () => {
  const source = await dilSite();
  await source.evaluate(() => {
    const turn = document.querySelector("[data-talvt-turn-state]")!;
    const reply = document.querySelector("[data-chatgpt-selection-message-id]")!;
    // Synthetic permutations cover multiple content blocks within one reply.
    // Message boundaries, not individual blocks, determine the snapshot order.
    const block = reply.querySelector("[data-dil-source-message-id]")!.cloneNode(true) as Element;
    block.querySelector("[data-dil-message-id]")!.innerHTML = "<p>Another block in the same reply.</p>";
    reply.querySelector("[data-markdown-text-style]")!.append(block);
    const second = reply.cloneNode(true) as Element;
    second.setAttribute("data-chatgpt-selection-message-id", "synthetic-second");
    second.querySelector("[data-dil-message-id]")!.innerHTML = "<p>Consecutive assistant reply.</p>";
    turn.append(second);
    const user = document.querySelector("[data-user-message-bubble]")!.cloneNode(true) as Element;
    user.querySelector(".whitespace-pre-wrap")!.textContent = "Second user message.";
    turn.append(user);
    for (const attributes of [{ hidden: "" }, { "aria-hidden": "true" }, { style: "display:none" }]) {
      const hidden = document.createElement("div");
      for (const [name, value] of Object.entries(attributes)) hidden.setAttribute(name, value!);
      hidden.append(reply.cloneNode(true)); turn.append(hidden);
    }
    for (const tag of ["aside", "nav"]) {
      const preview = document.createElement(tag); preview.append(reply.cloneNode(true)); document.body.append(preview);
    }
    const editor = document.createElement("div"); editor.contentEditable = "true"; editor.append(reply.cloneNode(true)); document.body.append(editor);
    const controls = document.createElement("div"); controls.setAttribute("role", "toolbar"); controls.textContent = "Provider controls"; turn.append(controls);
  });
  const reply = await captureReply(source);
  expect(reply.ok, reply.error).toBe(true);
  expect(reply.value.messages.map((message: { role: string }) => message.role)).toEqual(["user", "assistant", "assistant", "user"]);
  expect(reply.value.messages[1].content).toContain("Last paragraph.\n\nAnother block in the same reply.");
  expect(reply.value.messages[2].content).toBe("Consecutive assistant reply.\n\nAnother block in the same reply.");
  expect(reply.value.messages[3].content).toBe("Second user message.");
  expect(JSON.stringify(reply.value.messages)).not.toMatch(/Provider controls|Hidden duplicate prose|Synthetic speaker label/);
});

test("DIL markers do not turn generic selections into assistant replies or conceal unknown turn text", async () => {
  const source = await dilSite();
  const original = await source.locator("main").innerHTML();
  for (const attribute of ["data-markdown-text-style", "data-dil-source-message-id", "data-dil-message-id"]) {
    await source.locator("main").evaluate((main, { markup, attribute }) => {
      main.innerHTML = markup;
      main.querySelector(`[${attribute}]`)!.removeAttribute(attribute);
      // The generic message boundary must still fail closed without a turn wrapper.
      main.querySelector("[data-talvt-turn-state]")!.removeAttribute("data-talvt-turn-state");
    }, { markup: original, attribute });
    expect(await captureReply(source)).toMatchObject({ ok: false });
  }
  await source.locator("main").evaluate((main, markup) => {
    main.innerHTML = markup;
    main.querySelector("[data-talvt-turn-state]")!.append("Unrecognized visible sibling prose");
  }, original);
  expect(await captureReply(source)).toMatchObject({ ok: false, error: expect.stringContaining("will not omit part of the conversation") });
  expect(await stored()).toEqual({});
});

test("DIL renderer markers do not override user authors or accept mixed-author boundaries", async () => {
  const source = await dilSite();
  const original = await source.locator("main").innerHTML();
  await source.locator("[data-chatgpt-selection-message-id]").evaluate(reply => {
    const bubble = document.createElement("div"); bubble.setAttribute("data-user-message-bubble", "");
    reply.before(bubble); bubble.append(reply);
  });
  const inUserBubble = await captureReply(source);
  expect(inUserBubble.ok, inUserBubble.error).toBe(true);
  expect(inUserBubble.value.messages.map((message: { role: string }) => message.role)).toEqual(["user", "user"]);
  await source.locator("main").evaluate((main, markup) => {
    main.innerHTML = markup;
    main.querySelector("[data-chatgpt-selection-message-id]")!.setAttribute("data-message-author-role", "user");
  }, original);
  const explicitUser = await captureReply(source);
  expect(explicitUser.ok, explicitUser.error).toBe(true);
  expect(explicitUser.value.messages.map((message: { role: string }) => message.role)).toEqual(["user", "user"]);
  await source.locator("main").evaluate((main, markup) => {
    main.innerHTML = markup;
    main.querySelector("[data-chatgpt-selection-message-id]")!.append(main.querySelector("[data-user-message-bubble]")!.cloneNode(true));
  }, original);
  expect(await captureReply(source)).toMatchObject({ ok: false, error: expect.stringContaining("speaker could not be identified") });
});

test("an existing ChatGPT conversation needs only the URL flag and follows URL-only navigation", async () => {
  const source = await context.newPage();
  const url = "https://chatgpt.com/c/existing-without-mode-ui?temporary-chat=true";
  await source.route(url, route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><html><body><main><div data-talvt-turn-state="complete"><div data-user-message-bubble><div class="text-size-chat whitespace-pre-wrap">Synthetic existing message</div></div></div></main></body></html>',
  }));
  await source.goto(url);
  await expect(source.locator("header, h1, h2, [role=heading]")).toHaveCount(0);
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  const page = await vaultPage(source);
  await expect(page.locator("#source-status")).toHaveText("Temporary chat detected.");
  await source.evaluate(() => { history.replaceState({}, "", "/c/regular-without-mode-ui"); });
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  await source.evaluate(() => { history.replaceState({}, "", "/c/existing-without-mode-ui?temporary-chat=true"); });
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  await source.evaluate(() => { history.replaceState({}, "", "/c/existing-without-mode-ui?temporary-chat=false"); });
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  expect(await stored()).toEqual({});
});

test("ChatGPT first send keeps the lock after the URL flag and toggle become a static heading", async () => {
  const source = await context.newPage();
  await source.goto("https://chatgpt.com/?temporary-chat=true");
  await source.evaluate(() => {
    document.querySelector("header")!.innerHTML = '<button aria-label="Temporary chat">Temporary</button>';
    const main = document.querySelector("main")!;
    main.innerHTML = '<form><textarea id="composer" aria-label="Message"></textarea><button type="submit">Send test message</button></form>';
    main.querySelector("form")!.addEventListener("submit", event => {
      event.preventDefault();
      history.replaceState({}, "", "/c/temporary-after-first-send");
      document.querySelector("header")!.innerHTML = '<div><div>Temporary Chat</div></div>';
      main.innerHTML = '<article data-testid="conversation-turn-0" data-turn="user"><h5 class="sr-only">You said:</h5><div class="whitespace-pre-wrap">First sent message</div></article><article data-testid="conversation-turn-1" data-turn="assistant"><h6 class="sr-only">ChatGPT said:</h6><div class="markdown"><p>First response</p></div></article><button data-testid="stop-button">Stop</button>';
    });
  });
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  await source.locator("#composer").fill("First sent message");
  await source.getByRole("button", { name: "Send test message" }).click();
  const page = await vaultPage(source);
  await expect(page.locator("#source-status")).toHaveText("Temporary chat detected.");
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#notice")).toContainText("still streaming");
  await source.locator('[data-testid="stop-button"]').evaluate(element => element.remove());
  await save(page, "After first send");
  await page.locator(".record").click();
  await expect(page.locator("#read-content .message")).toHaveCount(2);
  await expect(page.locator("#read-content .message.user .message-content")).toHaveText("First sent message");
  await expect(page.locator("#read-content .message.assistant .message-content")).toHaveText("First response");
  await source.evaluate(() => {
    history.pushState({}, "", "/c/regular-existing-chat");
    document.querySelector("header")!.innerHTML = '<button aria-label="Temporary chat">Temporary</button>';
  });
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
});

test("ChatGPT captures semantic turns without a main landmark and never includes sidebar previews", async () => {
  const source = await site();
  await source.evaluate(() => {
    document.querySelector("main")!.outerHTML = '<section id="conversation"><article data-testid="conversation-turn-0" data-turn="user"><h5 class="sr-only">You said:</h5><div class="whitespace-pre-wrap">Outside main user</div></article><article data-testid="conversation-turn-1" data-turn="assistant"><h6 class="sr-only">ChatGPT said:</h6><div data-message-author-role="assistant"><div class="markdown"><p>Answer part one</p></div><div class="markdown"><p>Answer part two</p></div><button>Copy</button></div></article><textarea>Do not capture draft</textarea></section>';
    document.querySelector("aside")!.innerHTML = '<div data-message-author-role="user">Sidebar preview must not leak</div>';
    document.body.insertAdjacentHTML("beforeend", '<div role="dialog"><article data-testid="conversation-turn-preview" data-turn="assistant">Dialog preview must not leak</article></div>');
  });
  const page = await vaultPage(source);
  await create(page); await save(page, "Semantic turns");
  await page.locator(".record").click();
  await expect(page.locator("#read-content .message")).toHaveCount(2);
  await expect(page.locator("#read-content .message.user .message-content")).toHaveText("Outside main user");
  await expect(page.locator("#read-content .message.assistant .message-content")).toHaveText("Answer part one\n\nAnswer part two");
  await expect(page.locator("#read-content")).not.toContainText("must not leak");
  await expect(page.locator("#read-content")).not.toContainText("Do not capture draft");
});

test("ChatGPT captures display-contents wrappers but not hidden messages or hidden ancestors", async () => {
  const source = await site();
  await source.evaluate(() => {
    document.querySelectorAll('[data-message-author-role]').forEach(element => { (element as HTMLElement).style.display = "contents"; });
    document.querySelector("main")!.insertAdjacentHTML("beforeend", '<div style="display:none"><div data-message-author-role="user" style="display:contents"><p>Hidden ancestor secret</p></div></div><div data-message-author-role="assistant" style="display:none"><p>Hidden message secret</p></div>');
  });
  const page = await vaultPage(source);
  await create(page); await save(page, "Boxless wrappers");
  await page.locator(".record").click();
  await expect(page.locator("#read-content .message")).toHaveCount(2);
  await expect(page.locator("#read-content")).toContainText(secret);
  await expect(page.locator("#read-content")).not.toContainText("Hidden ancestor secret");
  await expect(page.locator("#read-content")).not.toContainText("Hidden message secret");
});

test("ChatGPT uses explicit turn speaker headings, not guessed alternation or message text", async () => {
  const source = await site();
  await source.evaluate(() => {
    document.querySelector("main")!.innerHTML = '<article data-testid="conversation-turn-0"><h5 class="sr-only">You said:</h5><div class="whitespace-pre-wrap">One</div></article><article data-testid="conversation-turn-1"><h5 class="sr-only">You said:</h5><div class="whitespace-pre-wrap">Two</div></article><article data-testid="conversation-turn-2"><h6 class="sr-only">ChatGPT said:</h6><div class="markdown"><p>Response</p><header><div>Temporary Chat</div></header></div></article>';
    document.querySelector("header")!.innerHTML = '<button aria-label="Temporary chat">Temporary</button>';
  });
  await expect(source.locator("#quiet-vault-button")).toHaveCount(0);
  const page = await vaultPage(source);
  await create(page); await save(page, "Explicit speakers", true);
  await page.locator(".record").click();
  await expect(page.locator("#read-content .message.user")).toHaveCount(2);
  await expect(page.locator("#read-content .message.assistant")).toHaveCount(1);
  await expect(page.locator("#read-content")).not.toContainText("You said:");
  await source.locator('article[data-testid="conversation-turn-1"] > h5').evaluate(element => element.remove());
  await page.locator("#capture").click();
  await expect(page.locator("#notice")).toContainText("speaker");
  await expect(page.locator(".record")).toHaveCount(1);
});

test("save, edit title, encrypt, lock, search, unlock, render text safely, and persist", async () => {
  const source = await site();
  await source.locator(".markdown").evaluate(element => {
    const hidden = document.createElement("span");
    hidden.style.display = "none"; hidden.textContent = "hidden-inner-secret"; element.append(hidden);
  });
  const page = await vaultPage(source);
  await expect(page.locator("#source-status")).toHaveText("Temporary chat detected.");
  await create(page);
  await save(page);
  const data = JSON.stringify(await stored());
  expect(data).not.toContain("A title I chose");
  expect(data).not.toContain(secret);
  expect(data).not.toContain(password);
  expect(data).not.toContain("Unsent draft");
  expect(data).not.toContain("Unrelated sidebar");
  await page.locator(".record").click();
  await expect(page.locator("#read-content")).toContainText(secret);
  await expect(page.locator("#read-content pre code")).toContainText("const n = 7;\n  // preserve indentation");
  await expect(page.locator("#read-content")).toContainText("<img src=x onerror=alert(1)>");
  await expect(page.locator("#read-content img")).toHaveCount(0);
  await expect(page.locator("#read-content button")).toHaveCount(1);
  await expect(page.locator("#read-content .copy-code")).toHaveText("Copy code");
  await expect(page.locator("#read-content")).not.toContainText("Fake control inside a message");
  await expect(page.locator("#read-content")).not.toContainText("hidden-inner-secret");
  await page.screenshot({ path: "test-results/hush-unlocked.png", fullPage: true });
  await page.locator("#lock").click();
  await expect(page.locator("#read-content")).toHaveText("");
  await expect(page.locator("#search")).toBeDisabled();
  await expect(page.locator("#search")).toHaveValue("");
  await expect(page.locator(".record")).toHaveCount(0);
  expect(await page.locator("body").innerHTML()).not.toContain("A title I chose");
  await page.locator("#passphrase").fill("this is the wrong password");
  await page.locator("#auth-submit").click();
  await expect(page.locator("#notice")).toContainText("Could not unlock");
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await page.locator("#passphrase").fill(password);
  await page.locator("#auth-submit").click();
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  await page.locator(".record").click();
  await expect(page.locator("#read-content")).toContainText(secret);
  await page.close();
  const reopened = await vaultPage();
  await expect(reopened.locator("#lock-state")).toHaveText("LOCKED");
  await expect(reopened.locator(".record")).toHaveCount(0);
  expect(await reopened.locator("body").innerHTML()).not.toContain("A title I chose");
  await expect(reopened.locator("#search")).toBeDisabled();
  await expect(reopened.locator("#read-content")).toHaveText("");
});

test("Claude extraction avoids nested duplicates; manual saving requires explicit confirmation", async () => {
  const source = await site("claude.ai", "regular");
  const page = await vaultPage(source);
  await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#snapshot-info")).toContainText("2 loaded messages");
  await expect(page.locator("#manual-row")).toBeVisible();
  await page.locator("#chat-title").fill("Claude manual snapshot");
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator(".record")).toHaveCount(0);
  await page.locator("#manual-confirm").check();
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator(".record")).toHaveCount(1);
  await page.locator(".record").click();
  await expect(page.locator("#read-content .message")).toHaveCount(2);
  await expect(page.locator("#read-content")).toContainText("  // preserve indentation");
  await source.evaluate(() => {
    const stop = document.createElement("button"); stop.textContent = "Stop response"; document.querySelector("main")!.append(stop);
  });
  await page.locator("#capture").click();
  await expect(page.locator("#notice")).toContainText("still streaming");
  await expect(page.locator(".record")).toHaveCount(1);
});

test("list deletion requires unlocking and confirmation, preserves other ciphertext, and updates the open reader", async () => {
  const source = await site(); const page = await vaultPage(source); await create(page);
  await save(page, "Keep me"); await save(page, "Delete me");
  const before = validateVault((await stored()).quietVault);
  const kept = before.records[1]!;
  expect(await openTitle(before, await unlockVault(before, password), kept)).toBe("Keep me");
  await page.locator("#lock").click();
  await expect(page.locator(".delete-conversation")).toHaveCount(0);
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  page.once("dialog", dialog => { expect(dialog.message()).toContain("Delete me"); return dialog.dismiss(); });
  await page.getByRole("button", { name: "Delete conversation: Delete me", exact: true }).click();
  await expect(page.locator(".record")).toHaveCount(2);
  expect(validateVault((await stored()).quietVault)).toEqual(before);
  await page.locator(".record").filter({ hasText: "Delete me" }).click();
  await page.setViewportSize({ width: 480, height: 900 });
  await page.screenshot({ path: "test-results/hush-delete.png", fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Delete conversation: Delete me", exact: true }).click();
  await expect(page.locator("#notice")).toContainText("Exported backups are unchanged");
  await expect(page.locator(".record strong")).toHaveText(["Keep me"]);
  await expect(page.locator("#reader")).toBeHidden();
  await expect(page.locator("#read-content")).toHaveText("");
  const after = validateVault((await stored()).quietVault);
  expect(after.records).toEqual([kept]);
  expect(after.kdf).toEqual(before.kdf); expect(after.check).toEqual(before.check);
  await page.locator(".record").click();
  await expect(page.locator("#read-content")).toContainText(secret);
});

test("stale-window deletion cannot overwrite a newer vault and a pending capture survives deleting another record", async () => {
  const source = await site(); const first = await vaultPage(source); await create(first); await save(first, "Original");
  const second = await vaultPage(source); await second.locator("#passphrase").fill(password); await second.locator("#auth-submit").click();
  await save(first, "Newer");
  const before = await stored();
  second.once("dialog", dialog => dialog.accept());
  await second.getByRole("button", { name: "Delete conversation: Original", exact: true }).click();
  await expect(second.locator("#notice")).toContainText("vault changed in another window");
  expect(await stored()).toEqual(before);
  await first.locator("#capture").click();
  await expect(first.locator("#preview-content .message")).toHaveCount(2);
  await first.locator("#chat-title").fill("Pending title");
  first.once("dialog", dialog => dialog.accept());
  await first.getByRole("button", { name: "Delete conversation: Original", exact: true }).click();
  await expect(first.locator(".record strong")).toHaveText(["Newer"]);
  await expect(first.locator("#preview-content .message")).toHaveCount(2);
  await expect(first.locator("#chat-title")).toHaveValue("Pending title");
});

test("saved transcripts can be renamed, searched, reopened, and backed up without changing their messages or identity", async () => {
  const source = await dilSite(); const page = await vaultPage(source);
  await create(page); await save(page, "Original question");
  await page.locator(".record").click();
  const before = validateVault((await stored()).quietVault);
  const content = await page.locator("#read-content").innerHTML();
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  await expect(page.locator("#rename-title")).toHaveValue("Original question");
  await expect(page.locator("#rename-title")).toBeFocused();
  await page.locator("#rename-title").fill("   ");
  await page.getByRole("button", { name: "Save title", exact: true }).click();
  await expect(page.locator("#notice")).toContainText("title between 1 and 200");
  expect(validateVault((await stored()).quietVault)).toEqual(before);
  await page.locator("#rename-title").fill("  A broader theme 🌿  ");
  await page.setViewportSize({ width: 480, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: "test-results/hush-rename.png", fullPage: true });
  await page.getByRole("button", { name: "Save title", exact: true }).click();
  await expect(page.locator("#notice")).toContainText("Transcript renamed");
  await expect(page.locator("#rename-form")).toBeHidden();
  await expect(page.locator("#reader-title")).toHaveText("A broader theme 🌿");
  await expect(page.locator(".record strong")).toHaveText("A broader theme 🌿");
  expect(await page.locator("#read-content").innerHTML()).toBe(content);
  const renamed = validateVault((await stored()).quietVault);
  expect(renamed.records).toHaveLength(1);
  expect({ ...renamed.records[0]!.meta, title: null }).toEqual({ ...before.records[0]!.meta, title: null });
  expect(await openTitle(renamed, await unlockVault(renamed, password), renamed.records[0]!)).toBe("A broader theme 🌿");
  expect(JSON.stringify(renamed)).not.toContain("A broader theme 🌿");
  expect(renamed.records[0]!.sealed.iv).not.toBe(before.records[0]!.sealed.iv);
  expect(JSON.stringify(renamed)).not.toContain("Words stay together");
  await page.locator("#search").fill("Original question"); await expect(page.locator(".record")).toHaveCount(0);
  await page.locator("#search").fill("broader theme"); await expect(page.locator(".record")).toHaveCount(1);
  await page.locator("#lock").click();
  await expect(page.locator(".record")).toHaveCount(0);
  await expect(page.locator("#search")).toHaveValue("");
  expect(await page.locator("body").innerHTML()).not.toContain("A broader theme 🌿");
  await expect(page.locator("#rename-record")).toBeHidden();
  await page.close();
  const reopened = await vaultPage(source);
  await reopened.locator("#passphrase").fill(password); await reopened.locator("#auth-submit").click();
  await expect(reopened.locator("#lock-state")).toHaveText("UNLOCKED");
  await reopened.locator(".record").click();
  await expect(reopened.locator("#reader-title")).toHaveText("A broader theme 🌿");
  expect(await reopened.locator("#read-content").innerHTML()).toBe(content);
  const downloadEvent = reopened.waitForEvent("download"); await reopened.locator("#export").click();
  const bytes = await readFile((await (await downloadEvent).path())!);
  expect(bytes.toString()).not.toContain("A broader theme 🌿");
  expect(bytes.toString()).not.toContain("Words stay together");
  await reopened.locator("#restore").click();
  await reopened.locator("#backup-file").setInputFiles({ name: "renamed.hush.json", mimeType: "application/json", buffer: bytes });
  await reopened.locator("#backup-password").fill(password); await reopened.locator("#replace-confirm").check();
  await reopened.getByRole("button", { name: "Verify & restore" }).click();
  await expect(reopened.locator("#notice")).toContainText("Backup verified and restored");
  await reopened.locator(".record").click();
  await expect(reopened.locator("#reader-title")).toHaveText("A broader theme 🌿");
  expect(await reopened.locator("#read-content").innerHTML()).toBe(content);
});

test("cancelling, Escape, closing, and locking discard unsaved title edits", async () => {
  const source = await site(); const page = await vaultPage(source); await create(page); await save(page, "Keep this title");
  await page.locator(".record").click();
  const before = await stored();
  for (const cancel of ["button", "escape", "close", "lock"]) {
    await page.locator("#rename-record").click();
    await page.locator("#rename-title").fill("Unsaved replacement");
    if (cancel === "button") await page.locator("#cancel-rename").click();
    if (cancel === "escape") await page.locator("#rename-title").press("Escape");
    if (cancel === "close") await page.locator("#close-reader").click();
    if (cancel === "lock") await page.locator("#lock").click();
    await expect(page.locator("#rename-form")).toBeHidden();
    await expect(page.locator("#rename-title")).toHaveValue("");
    expect(await stored()).toEqual(before);
    if (cancel === "button" || cancel === "escape") await expect(page.locator("#rename-record")).toBeFocused();
    if (cancel === "close") await page.locator(".record").click();
  }
  await expect(page.locator("#read-content")).toHaveText("");
  await expect(page.locator(".record")).toHaveCount(0);
  expect(await page.locator("body").innerHTML()).not.toContain("Keep this title");
});

test("a stale archive window cannot overwrite another window's renamed title", async () => {
  const source = await site(); const first = await vaultPage(source); await create(first); await save(first, "Original title");
  await first.locator(".record").click();
  const stale = await vaultPage(source);
  await stale.locator("#passphrase").fill(password); await stale.locator("#auth-submit").click();
  await expect(stale.locator("#lock-state")).toHaveText("UNLOCKED");
  await stale.locator(".record").click();
  await first.locator("#rename-record").click(); await first.locator("#rename-title").fill("Winning title");
  await first.getByRole("button", { name: "Save title", exact: true }).click();
  await expect(first.locator("#reader-title")).toHaveText("Winning title");
  const winner = await stored();
  await stale.locator("#rename-record").click(); await stale.locator("#rename-title").fill("Stale replacement");
  await stale.getByRole("button", { name: "Save title", exact: true }).click();
  await expect(stale.locator("#notice")).toContainText("changed in another window");
  await expect(stale.locator("#reader-title")).toHaveText("Original title");
  expect(await stored()).toEqual(winner);
});

test("locking during title encryption prevents a late rename commit or restored decrypted UI", async () => {
  const source = await site(); const page = await vaultPage(source); await create(page); await save(page, "Keep original");
  await page.locator(".record").click();
  const before = await stored();
  await page.evaluate(() => {
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    let release!: () => void; let finished!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const done = new Promise<void>(resolve => { finished = resolve; });
    Object.defineProperty(globalThis, "releaseRenameEncryption", { value: release });
    Object.defineProperty(globalThis, "renameEncryptionDone", { value: done });
    Object.defineProperty(crypto.subtle, "encrypt", {
      configurable: true,
      value: async (...args: Parameters<SubtleCrypto["encrypt"]>) => {
        await gate;
        try { return await original(...args); } finally { finished(); }
      },
    });
  });
  await page.locator("#rename-record").click(); await page.locator("#rename-title").fill("Must not be committed");
  await page.getByRole("button", { name: "Save title", exact: true }).click();
  await expect(page.locator("#cancel-rename")).toBeDisabled();
  await page.locator("#lock").click();
  await page.evaluate(async () => {
    const state = globalThis as typeof globalThis & { releaseRenameEncryption: () => void; renameEncryptionDone: Promise<void> };
    state.releaseRenameEncryption(); await state.renameEncryptionDone;
    // Drain the rename's promise continuations after native encryption finishes.
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator("#reader")).toBeHidden();
  await expect(page.locator("#rename-form")).toBeHidden();
  await expect(page.locator("#read-content")).toHaveText("");
  await expect(page.locator("#rename-title")).toHaveValue("");
  expect(await stored()).toEqual(before);
});

test("legacy titles migrate on unlock without rewriting conversations or exposing a locked index", async () => {
  const body = { version: 1 as const, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "user" as const, content: "Legacy synthetic body" }] };
  const { vault: legacy } = await createLegacyVault(password, [{ title: "Legacy private heading", body }]);
  await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), legacy);
  const page = await vaultPage();
  await expect(page.locator(".record")).toHaveCount(0);
  await expect(page.locator("#search")).toBeDisabled();
  await expect(page.locator("#export")).toBeDisabled();
  expect(await page.locator("body").innerHTML()).not.toContain("Legacy private heading");
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator(".record strong")).toHaveText("Legacy private heading");
  const upgraded = validateVault((await stored()).quietVault);
  expect(upgraded.version).toBe(2); expect(upgraded.kdf).toEqual(legacy.kdf); expect(upgraded.check).toEqual(legacy.check);
  expect(upgraded.records[0]!.sealed).toEqual(legacy.records[0]!.sealed);
  expect(JSON.stringify(await stored())).not.toContain("Legacy private heading");
  await page.locator("#search").fill("private heading"); await expect(page.locator(".record")).toHaveCount(1);
  await page.locator(".record").click(); await expect(page.locator("#read-content")).toContainText("Legacy synthetic body");
  await page.locator("#lock").click(); await expect(page.locator("#search")).toHaveValue("");
  expect(await page.locator("body").innerHTML()).not.toContain("Legacy private heading");
  const download = page.waitForEvent("download"); await page.locator("#export").click();
  const bytes = await readFile((await (await download).path())!);
  expect(bytes.toString()).not.toContain("Legacy private heading");
  expect(JSON.parse(bytes.toString()).version).toBe(2);
});

test("legacy backup restore authenticates and upgrades before replacing the local vault", async () => {
  const { vault: legacy } = await createLegacyVault(password, [{ title: "Imported legacy heading", body: {
    version: 1, sourceUrl: "https://claude.ai/chat/synthetic", messages: [{ role: "assistant", content: "Legacy backup body" }],
  } }]);
  const page = await vaultPage(); await create(page);
  const original = await stored();
  await page.locator("#restore").click();
  const upload = async (value: unknown) => {
    await page.locator("#backup-file").setInputFiles({ name: "legacy.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(value)) });
    await page.locator("#backup-password").fill(password); await page.locator("#replace-confirm").check();
    await page.getByRole("button", { name: "Verify & restore" }).click();
  };
  const forged = structuredClone(legacy); forged.records[0]!.meta.title = "Forged legacy heading";
  await upload(forged); await expect(page.locator("#notice")).toContainText("Could not unlock");
  expect(await stored()).toEqual(original);
  await upload(legacy); await expect(page.locator("#notice")).toContainText("Backup verified and restored");
  await expect(page.locator(".record strong")).toHaveText("Imported legacy heading");
  const restored = validateVault((await stored()).quietVault);
  expect(restored.version).toBe(2); expect(restored.records[0]!.sealed).toEqual(legacy.records[0]!.sealed);
  expect(JSON.stringify(await stored())).not.toContain("Imported legacy heading");
});

test("passkey enrollment survives title migration and unlocks the upgraded vault", async () => {
  const { vault: legacy } = await createLegacyVault(password, [{ title: "Passkey legacy heading", body: {
    version: 1, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "user", content: "Passkey migration body" }],
  } }]);
  await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), legacy);
  let page = await vaultPage();
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator(".record")).toHaveCount(1);
  await page.evaluate(installFakePasskeys, fakeJwk);
  await page.locator("#settings").click(); await page.locator("#touch-toggle").click();
  await page.locator("#touch-passphrase").fill(password); await page.getByRole("button", { name: "Enable Touch ID", exact: true }).click();
  await expect(page.locator("#touch-status")).toContainText("enabled and verified");
  const enrollment = (await stored()).hushPasskey;
  await page.close();
  // Same key/check/enrollment as a pre-upgrade installation; only the old vault is reseeded.
  await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), legacy);
  page = await vaultPage(); await page.evaluate(installFakePasskeys, fakeJwk);
  await page.locator("#touch-unlock").click();
  await expect(page.locator(".record strong")).toHaveText("Passkey legacy heading");
  expect((await stored()).hushPasskey).toEqual(enrollment);
  expect(validateVault((await stored()).quietVault).version).toBe(2);
  await page.locator("#lock").click(); await page.locator("#touch-unlock").click();
  await expect(page.locator(".record strong")).toHaveText("Passkey legacy heading");
});

for (const stop of ["lock", "competing write"] as const) test(`legacy title migration cannot commit after ${stop}`, async () => {
  const { vault: legacy } = await createLegacyVault(password, [{ title: "Migration secret heading", body: {
    version: 1, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "user", content: "Migration body" }],
  } }]);
  await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), legacy);
  const page = await vaultPage();
  await page.evaluate(() => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let finished!: () => void; (window as any).titleCryptoDone = new Promise<void>(resolve => { finished = resolve; });
    (window as any).releaseTitle = release; (window as any).titleStarted = false;
    Object.defineProperty(crypto.subtle, "encrypt", { configurable: true, value: async (...args: Parameters<SubtleCrypto["encrypt"]>) => {
      (window as any).titleStarted = true; await gate;
      try { return await encrypt(...args); } finally { finished(); }
    } });
  });
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect.poll(() => page.evaluate(() => (window as any).titleStarted)).toBe(true);
  let expected = legacy;
  if (stop === "lock") await page.locator("#lock").click();
  else {
    expected = { ...legacy, revision: crypto.randomUUID(), records: [] };
    await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), expected);
  }
  await page.evaluate(async () => {
    (window as any).releaseTitle(); await (window as any).titleCryptoDone;
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  if (stop === "competing write") await expect(page.locator("#notice")).toContainText("changed in another window");
  expect((await stored()).quietVault).toEqual(expected);
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator(".record")).toHaveCount(0);
  expect(await page.locator("body").innerHTML()).not.toContain("Migration secret heading");
});

for (const stop of ["lock", "expiry", "pagehide"] as const) test(`late title decryption cannot repopulate the view after ${stop}`, async () => {
  const created = await createEncryptedVault(password);
  const saved = await addConversation(created.vault, created.key, "Late synthetic title", {
    version: 1, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "user", content: "Late synthetic body" }],
  });
  await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), saved);
  const page = await vaultPage();
  await page.evaluate(() => {
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    let finished!: () => void; (window as any).titleCryptoDone = new Promise<void>(resolve => { finished = resolve; });
    (window as any).releaseTitle = release; (window as any).titleStarted = false;
    Object.defineProperty(crypto.subtle, "decrypt", { configurable: true, value: async (...args: Parameters<SubtleCrypto["decrypt"]>) => {
      const aad = JSON.parse(new TextDecoder().decode((args[0] as AesGcmParams).additionalData));
      if (aad[2] !== "title") return decrypt(...args);
      (window as any).titleStarted = true; await gate;
      try { return await decrypt(...args); } finally { finished(); }
    } });
  });
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect.poll(() => page.evaluate(() => (window as any).titleStarted)).toBe(true);
  if (stop === "lock") await page.locator("#lock").click();
  if (stop === "pagehide") await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
  if (stop === "expiry") await page.evaluate(() => {
    const expired = Date.now() + 61 * 60_000; Date.now = () => expired; window.dispatchEvent(new Event("focus"));
  });
  await page.evaluate(async () => {
    (window as any).releaseTitle(); await (window as any).titleCryptoDone;
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  });
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator(".record")).toHaveCount(0);
  await expect(page.locator("#search")).toHaveValue(""); await expect(page.locator("#search")).toBeDisabled();
  expect(await page.locator("body").innerHTML()).not.toContain("Late synthetic title");
  expect((await stored()).quietVault).toEqual(saved);
});

test("failed legacy migration preserves the original and warns before a recovery export", async () => {
  const { vault: legacy } = await createLegacyVault(password, [{ title: "Damaged legacy heading", body: {
    version: 1, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "user", content: "Damaged legacy body" }],
  } }]);
  legacy.records[0]!.meta.title = "Tampered legacy heading";
  await worker.evaluate(vault => chrome.storage.local.set({ quietVault: vault }), legacy);
  const page = await vaultPage();
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#notice")).toContainText("Title upgrade could not complete");
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  expect((await stored()).quietVault).toEqual(legacy);
  await expect(page.locator("#export")).toHaveText("Export original backup");
  page.once("dialog", dialog => { expect(dialog.message()).toContain("NOT encrypted"); return dialog.accept(); });
  const download = page.waitForEvent("download"); await page.locator("#export").click();
  const bytes = await readFile((await (await download).path())!);
  expect(JSON.parse(bytes.toString())).toEqual(legacy);
  await expect(page.locator("#notice")).toContainText("titles are readable");
});

test("encrypted backup export/restore; wrong passwords and tampering cannot overwrite the vault", async () => {
  const source = await site("chat.openai.com");
  const page = await vaultPage(source);
  await create(page); await save(page, "Backup title");
  const downloadEvent = page.waitForEvent("download");
  await page.locator("#export").click();
  const download = await downloadEvent;
  expect(download.suggestedFilename()).toMatch(/^hush-\d{4}-\d{2}-\d{2}\.hush\.json$/);
  const bytes = await readFile((await download.path())!);
  expect(bytes.toString()).not.toContain("Backup title");
  expect(bytes.toString()).not.toContain(secret);
  const original = JSON.stringify(await stored());
  await page.locator("#restore").click();
  const upload = async (data: Buffer, passphrase: string) => {
    await page.locator("#backup-file").setInputFiles({ name: "backup.quiet-vault.json", mimeType: "application/json", buffer: data });
    await page.locator("#backup-password").fill(passphrase);
    await page.locator("#replace-confirm").check();
    await page.getByRole("button", { name: "Verify & restore" }).click();
  };
  await upload(bytes, "wrong backup password");
  await expect(page.locator("#notice")).toContainText("Could not unlock");
  expect(JSON.stringify(await stored())).toEqual(original);
  const corrupted = JSON.parse(bytes.toString());
  const sealedTitle = corrupted.records[0].meta.title;
  sealedTitle.ciphertext = (sealedTitle.ciphertext[0] === "A" ? "B" : "A") + sealedTitle.ciphertext.slice(1);
  await upload(Buffer.from(JSON.stringify(corrupted)), password);
  await expect(page.locator("#notice")).toContainText("Could not unlock");
  expect(JSON.stringify(await stored())).toEqual(original);
  await upload(bytes, password);
  await expect(page.locator("#notice")).toContainText("Backup verified and restored");
  await page.locator(".record").click();
  await expect(page.locator("#read-content")).toContainText(secret);
  page.once("dialog", dialog => dialog.accept());
  await page.locator("#delete-record").click();
  await expect(page.locator(".record")).toHaveCount(0);
});

test("default fixed 30-minute expiry clears decrypted UI and the vault remains locked", async () => {
  const source = await site();
  const page = await vaultPage(source);
  await page.clock.install();
  await create(page); await save(page);
  await page.locator(".record").click();
  await expect(page.locator("#read-content")).toContainText(secret);
  await page.clock.fastForward(29 * 60_000);
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  await page.clock.fastForward(60_100);
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator("#read-content")).toHaveText("");
  await expect(page.locator("#notice")).toContainText("fixed session expired");
  await expect(page.locator(".record")).toHaveCount(0);
  await expect(page.locator("#search")).toBeDisabled();
  await expect(page.locator("#search")).toHaveValue("");
  expect(await page.locator("body").innerHTML()).not.toContain("A title I chose");
});

test("capture preview preserves formatting and literal user text before saving a styled conversation", async () => {
  const source = await site();
  await source.evaluate(() => {
    document.querySelector('[data-message-author-role="user"]')!.innerHTML = '<div class="whitespace-pre-wrap">**literal, not bold**\n  preserve these spaces\n&lt;img src=x onerror=alert(1)&gt;</div>';
    document.querySelector('[data-message-author-role="assistant"]')!.innerHTML = '<div class="markdown"><h2>A quieter place for your thoughts</h2><p>A paragraph with <strong>bold</strong>, <em>emphasis</em>, <del>old wording</del>, and <code>inline code</code>.</p><ul><li>First idea<ul><li>A nested detail</li></ul></li><li>Second idea</li></ul><ol start="3"><li>A numbered step</li></ol><blockquote><p>Keep what matters.</p></blockquote><table><thead><tr><th>Feature</th><th style="text-align:right">Result</th></tr></thead><tbody><tr><td>Text | code</td><td><strong>Preserved</strong></td></tr></tbody></table><pre><code class="language-ts">const message = "stay local";\n  console.log(message);\n</code></pre><p><a href="https://example.test/docs">A useful reference</a> and <a href="javascript:alert(1)">an unsafe link</a>.</p><span hidden>hidden-rich-secret</span><button>Provider copy button</button></div>';
  });
  const page = await vaultPage(source); await create(page);
  await page.setViewportSize({ width: 1280, height: 1100 });
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content .message")).toHaveCount(2);
  const preview = page.locator("#preview-content");
  await expect(preview.locator(".user .message-content")).toHaveText('**literal, not bold**\n  preserve these spaces\n<img src=x onerror=alert(1)>');
  await expect(preview.locator(".user strong, img")).toHaveCount(0);
  await expect(preview.locator(".assistant h2")).toHaveText("A quieter place for your thoughts");
  await expect(preview.locator(".assistant strong")).toHaveCount(2);
  await expect(preview.locator(".assistant em")).toHaveText("emphasis");
  await expect(preview.locator(".assistant s")).toHaveText("old wording");
  await expect(preview.locator("ul ul li")).toHaveText("A nested detail");
  await expect(preview.locator("ol")).toHaveAttribute("start", "3");
  await expect(preview.locator("blockquote")).toHaveText("Keep what matters.");
  await expect(preview.locator("table tbody td").first()).toHaveText("Text | code");
  await expect(preview.locator("table th").last()).toHaveCSS("text-align", "right");
  await expect(preview.locator("table tbody td").last()).toHaveCSS("text-align", "right");
  await expect(preview.locator("[style]")).toHaveCount(0);
  await expect(preview.locator("pre code")).toHaveText('const message = "stay local";\n  console.log(message);\n');
  await expect(preview.locator(".hljs-keyword")).toContainText("const");
  await expect(preview.locator("a")).toHaveCount(1);
  await expect(preview.locator("a")).toHaveAttribute("rel", "noopener noreferrer");
  await expect(preview).not.toContainText("hidden-rich-secret");
  await expect(preview).not.toContainText("Provider copy button");
  expect((await stored()).quietVault).toMatchObject({ records: [] });
  await page.locator("#chat-title").fill("A little room for privacy");
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator("#preview-content")).toHaveText("");
  expect(JSON.stringify(await stored())).not.toContain("stay local");
  await page.locator(".record").click();
  await expect(page.locator("#read-content .assistant h2")).toHaveText("A quieter place for your thoughts");
  await expect(page.locator("#read-content table")).toHaveCount(1);
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", { configurable: true, value: async (text: string) => {
      (globalThis as typeof globalThis & { copiedCode?: string }).copiedCode = text;
    } });
  });
  await page.locator("#read-content .copy-code").click();
  await expect(page.locator("#read-content .copy-code")).toHaveText("Copied");
  expect(await page.evaluate(() => (globalThis as typeof globalThis & { copiedCode?: string }).copiedCode)).toBe('const message = "stay local";\n  console.log(message);\n');
  await page.emulateMedia({ colorScheme: "light" });
  await page.screenshot({ path: "test-results/hush-rich-light.png", fullPage: true, animations: "disabled" });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator(".record.selected")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".record-row").filter({ has: page.locator(".record.selected") })).toHaveCSS("background-color", "rgb(39, 58, 46)");
  await page.screenshot({ path: "test-results/hush-rich-dark.png", fullPage: true, animations: "disabled" });
  await page.setViewportSize({ width: 480, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator("#lock").click();
  await expect(page.locator("#read-content, #preview-content")).toHaveText(["", ""]);
});

test("preview cancellation is disabled while its confirmed save is being encrypted", async () => {
  const source = await site(); const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click();
  await page.evaluate(() => {
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    Object.defineProperty(globalThis, "releaseTestEncryption", { value: release, configurable: true });
    Object.defineProperty(crypto.subtle, "encrypt", {
      configurable: true,
      value: async (...args: Parameters<SubtleCrypto["encrypt"]>) => { await gate; return original(...args); },
    });
  });
  await page.getByRole("button", { name: "Encrypt & save" }).click();
  await expect(page.locator("#cancel-save")).toBeDisabled();
  expect((await stored()).quietVault).toMatchObject({ records: [] });
  await page.evaluate(() => (globalThis as typeof globalThis & { releaseTestEncryption: () => void }).releaseTestEncryption());
  await expect(page.locator("#notice")).toContainText("Saved locally");
  await expect(page.locator("#preview-content")).toHaveText("");
  await expect(page.locator(".record")).toHaveCount(1);
});

test("capture diagnostics cross real ports without text, storage, network, or an implicit save and survive a retry", async () => {
  const source = await dilSite(); const page = await vaultPage(source); await create(page);
  const before = await stored();
  const marker = await source.locator("[data-dil-message-id]").getAttribute("data-dil-message-id");
  await source.evaluate(() => {
    document.title = "PRIVATE-TITLE";
    history.replaceState({}, "", "/c/PRIVATE-URL?temporary-chat=true");
    const node = document.querySelector("[data-dil-message-id]")!; node.removeAttribute("data-dil-message-id");
    node.id = "PRIVATE-ID"; node.setAttribute("data-private-name", "PRIVATE-ATTRIBUTE");
    node.querySelector("p")!.textContent = "PRIVATE-REPLY";
  });
  let requests = 0; page.on("request", () => requests++); source.on("request", () => requests++);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (text: string) => { (window as any).copiedDiagnostic = text; },
  } }));
  await page.locator("#capture").click();
  await expect(page.locator("#notice")).toContainText("unsupported speaker or message layout");
  await expect(page.locator("#capture-diagnostic")).toBeVisible();
  await expect(page.locator("#save-panel")).toBeHidden();
  const text = (await page.locator("#capture-diagnostic-report").textContent())!;
  const report = JSON.parse(text);
  const version = JSON.parse(await readFile(resolve("package.json"), "utf8")).version;
  expect(report).toMatchObject({ hushVersion: version, phase: "starting", reason: "retry-limit" });
  expect(text).not.toMatch(/PRIVATE|Words stay|synthetic-dil|chatgpt\.com|conversation-id|private-name/);
  expect(text.length).toBeLessThan(128 * 1024);
  await page.locator("#copy-capture-diagnostic").click();
  await expect(page.locator("#capture-diagnostic-status")).toContainText("Diagnostic copied");
  expect(await page.evaluate(() => (window as any).copiedDiagnostic)).toBe(text);
  expect(await stored()).toEqual(before); expect(requests).toBe(0);
  await page.setViewportSize({ width: 480, height: 900 });
  await page.screenshot({ path: "test-results/hush-capture-diagnostic-052.png", fullPage: true });
  await page.locator("#capture-diagnostic-details summary").click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await source.locator("#PRIVATE-ID").evaluate((node, value) => node.setAttribute("data-dil-message-id", value!), marker);
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content .message")).toHaveCount(2);
  expect(await page.locator("#capture-diagnostic-report").textContent()).toBe(text);
  expect(await stored()).toEqual(before); // Preview, never an implicit save.
  await page.locator("#clear-capture-diagnostic").click();
  await expect(page.locator("#capture-diagnostic")).toBeHidden();
  await expect(page.locator("#capture-diagnostic-report")).toHaveText("");
  await expect(page.locator("#preview-content .message")).toHaveCount(2);
  await source.locator("#PRIVATE-ID").evaluate(node => node.removeAttribute("data-dil-message-id"));
  await page.locator("#capture").click(); await expect(page.locator("#capture-diagnostic")).toBeVisible();
  await page.close();
  const reopened = await vaultPage(source);
  await reopened.locator("#passphrase").fill(password); await reopened.locator("#auth-submit").click();
  await expect(reopened.locator("#lock-state")).toHaveText("UNLOCKED");
  await expect(reopened.locator("#capture-diagnostic")).toBeHidden();
  await expect(reopened.locator("#capture-diagnostic-report")).toHaveText("");
  expect(await stored()).toEqual(before);
});

test("capture diagnostics clear on fixed expiry and pending clipboard results cannot revive a locked view", async () => {
  const source = await dilSite(); const page = await vaultPage(source); await page.clock.install(); await create(page);
  await source.locator("[data-dil-message-id]").evaluate(node => node.removeAttribute("data-dil-message-id"));
  await page.locator("#capture").click(); await expect(page.locator("#capture-diagnostic")).toBeVisible();
  await page.clock.fastForward(30 * 60_000 + 100);
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
  await expect(page.locator("#capture-diagnostic-report")).toHaveText("");
  await expect(page.locator("#capture-diagnostic")).toBeHidden();
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  await page.locator("#capture").click(); await expect(page.locator("#capture-diagnostic")).toBeVisible();
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: () => new Promise<void>(resolve => { (window as any).releaseDiagnosticCopy = resolve; }),
  } }));
  await page.locator("#copy-capture-diagnostic").click();
  await page.locator("#lock").click();
  await page.evaluate(() => (window as any).releaseDiagnosticCopy());
  await expect(page.locator("#capture-diagnostic")).toBeHidden();
  await expect(page.locator("#capture-diagnostic-report")).toHaveText("");
  await expect(page.locator("#capture-diagnostic-status")).toHaveText("");
  await expect(page.locator("#lock-state")).toHaveText("LOCKED");
});

test("clipboard denial retains a reviewable diagnostic and locking during recovery cannot publish one later", async () => {
  const source = await dilSite(); const page = await vaultPage(source); await create(page);
  await source.locator("[data-dil-message-id]").evaluate(node => node.removeAttribute("data-dil-message-id"));
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async () => { throw new Error("Synthetic clipboard denial"); },
  } }));
  await page.locator("#capture").click(); await expect(page.locator("#capture-diagnostic")).toBeVisible();
  await page.locator("#copy-capture-diagnostic").click();
  await expect(page.locator("#notice")).toContainText("copy it manually");
  await expect(page.locator("#capture-diagnostic")).toBeVisible();
  await page.locator("#clear-capture-diagnostic").click();
  await page.locator("#capture").click();
  await expect(page.locator("#capture-progress")).toBeVisible();
  await page.locator("#lock").click();
  await source.evaluate(() => new Promise(resolve => setTimeout(resolve, 1700)));
  await expect(page.locator("#capture-diagnostic")).toBeHidden();
  await expect(page.locator("#capture-diagnostic-report")).toHaveText("");
  expect((await stored()).quietVault).toMatchObject({ records: [] });
});

test("cancel, locking, and failed recapture clear the plaintext preview and pending save", async () => {
  const source = await site(); const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content")).toContainText(secret);
  await page.locator("#cancel-save").click();
  await expect(page.locator("#preview-content")).toHaveText("");
  await expect(page.locator("#save-panel")).toBeHidden();
  await page.locator("#capture").click();
  await page.locator("#lock").click();
  await expect(page.locator("#preview-content")).toHaveText("");
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content")).toContainText(secret);
  await source.evaluate(() => {
    document.querySelector("main")!.insertAdjacentHTML("beforeend", '<div data-talvt-turn-state><div>This is an unrecognized model response, not a user bubble.</div></div>');
  });
  await page.locator("#capture").click();
  await expect(page.locator("#notice")).toContainText("unsupported speaker or message layout");
  await expect(page.locator("#preview-content")).toHaveText("");
  await expect(page.locator("#save-panel")).toBeHidden();
  expect((await stored()).quietVault).toMatchObject({ records: [] });
});

test("live turn containers never silently save only the user half of an unknown reply", async () => {
  const source = await site();
  await source.evaluate(() => {
    document.querySelector("main")!.innerHTML = '<div data-talvt-turn-state><div data-user-message-bubble><div class="whitespace-pre-wrap">Known user</div></div><div class="unrecognized-reply">Unknown assistant</div></div>';
  });
  const page = await vaultPage(source); await create(page);
  await page.locator("#capture").click();
  await expect(page.locator("#notice")).toContainText("will not omit part of the conversation");
  await expect(page.locator("#preview-content")).toHaveText("");
  await source.locator(".unrecognized-reply").evaluate(element => element.setAttribute("data-message-author-role", "assistant"));
  await page.locator("#capture").click();
  await expect(page.locator("#preview-content .message")).toHaveCount(2);
  await expect(page.locator("#preview-content .message.user")).toContainText("Known user");
  await expect(page.locator("#preview-content .message.assistant")).toContainText("Unknown assistant");
});

test("legacy snapshots remain literal and hostile formatted backups cannot execute or load resources", async () => {
  const { vault, key } = await createEncryptedVault(password);
  const legacy = await addConversation(vault, key, "Legacy literal", { version: 1, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "assistant", content: "**not retroactively bold**\n<script>window.renderAttack = true</script>" }] });
  const mixed = await addConversation(legacy, key, "Hostile markdown", { version: 2, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "assistant", format: "markdown", content: '# Safe heading\n\n<script>window.renderAttack = true</script>\n\n![remote image](https://exfil.example.test/image)\n\n[bad](javascript:alert(1))\n\n<iframe src="https://exfil.example.test/frame"></iframe>\n\n```html\n<img src=x onerror=alert(1)>\n```' }] });
  await worker.evaluate(value => chrome.storage.local.set({ quietVault: value }), mixed);
  const page = await vaultPage();
  await page.locator("#passphrase").fill(password); await page.locator("#auth-submit").click();
  await expect(page.locator("#lock-state")).toHaveText("UNLOCKED");
  let requests = 0; page.on("request", () => { requests++; });
  await page.locator(".record").filter({ hasText: "Legacy literal" }).click();
  await expect(page.locator("#read-content strong, #read-content script")).toHaveCount(0);
  await expect(page.locator("#read-content")).toContainText("**not retroactively bold**");
  await page.locator(".record").filter({ hasText: "Hostile markdown" }).click();
  await expect(page.locator("#read-content h1")).toHaveText("Safe heading");
  await expect(page.locator("#read-content script, #read-content iframe, #read-content img, #read-content a")).toHaveCount(0);
  await expect(page.locator("#read-content pre code")).toContainText("<img src=x onerror=alert(1)>");
  expect(await page.evaluate(() => (globalThis as typeof globalThis & { renderAttack?: boolean }).renderAttack)).toBeUndefined();
  expect(requests).toBe(0);
});

test("network is blocked and content scripts cannot access vault storage or storage RPC", async () => {
  const source = await context.newPage();
  const cdp = await context.newCDPSession(source);
  const worlds: { id: number; origin: string; name: string }[] = [];
  cdp.on("Runtime.executionContextCreated", event => worlds.push(event.context));
  await cdp.send("Runtime.enable");
  await source.goto("https://chatgpt.com/chat/security-test");
  await expect(source.locator("#quiet-vault-button")).toBeVisible();
  const page = await vaultPage(source); await create(page); await save(page);
  let requests = 0;
  const onRequest = () => { requests++; };
  page.on("request", onRequest);
  const networkBlocked = await page.evaluate(async () => {
    try { await fetch("https://exfil.example.test/test"); return false; }
    catch { return true; }
  });
  expect(networkBlocked).toBe(true);
  // CSP stops network delivery; Chromium may still emit a failed request event.
  expect(await page.evaluate(() => performance.getEntriesByType("resource").filter(entry => entry.name.includes("exfil.example")).length)).toBeLessThanOrEqual(1);
  page.off("request", onRequest);
  expect(requests).toBeLessThanOrEqual(1);
  const world = worlds.find(world => world.origin.includes(extensionId) || world.name.includes(extensionId));
  expect(world, JSON.stringify(worlds)).toBeDefined();
  const denial = await cdp.send("Runtime.evaluate", {
    contextId: world!.id,
    expression: `(async () => { try { await chrome.storage.local.get(null); return 'allowed'; } catch { return 'denied'; } })()`,
    awaitPromise: true, returnByValue: true,
  });
  expect(denial.result.value).toBe("denied");
  const rpcResult = await cdp.send("Runtime.evaluate", {
    contextId: world!.id,
    expression: `(async () => { try { const result = await chrome.runtime.sendMessage({type:'READ_VAULT'}); return result?.ok ? 'allowed' : 'denied'; } catch { return 'denied'; } })()`,
    awaitPromise: true, returnByValue: true,
  });
  expect(rpcResult.result.value).toBe("denied");
  const chatRpcResult = await cdp.send("Runtime.evaluate", {
    contextId: world!.id,
    expression: `(async () => { try { const result = await chrome.runtime.sendMessage({type:'CHAT_REQUEST',tabId:1,request:'CAPTURE_CHAT'}); return result?.ok ? 'allowed' : 'denied'; } catch { return 'denied'; } })()`,
    awaitPromise: true, returnByValue: true,
  });
  expect(chatRpcResult.result.value).toBe("denied");
  const toolbarRpcResult = await cdp.send("Runtime.evaluate", {
    contextId: world!.id,
    expression: `(async () => { try { const result = await chrome.runtime.sendMessage({type:'OPEN_TOOLBAR',tabId:1,token:'00000000-0000-4000-8000-000000000000'}); return result?.ok ? 'allowed' : 'denied'; } catch { return 'denied'; } })()`,
    awaitPromise: true, returnByValue: true,
  });
  expect(toolbarRpcResult.result.value).toBe("denied");
  for (const message of [{ type: "READ_SETTINGS" }, { type: "SET_DURATION", minutes: 60 }, { type: "SET_TOUCH_ID", enrollment: null }]) {
    const result = await cdp.send("Runtime.evaluate", {
      contextId: world!.id,
      expression: `(async () => { try { const result = await chrome.runtime.sendMessage(${JSON.stringify(message)}); return result?.ok ? 'allowed' : 'denied'; } catch { return 'denied'; } })()`,
      awaitPromise: true, returnByValue: true,
    });
    expect(result.result.value).toBe("denied");
  }
  const capturePortResult = await cdp.send("Runtime.evaluate", {
    contextId: world!.id,
    expression: `new Promise(resolve => { const port = chrome.runtime.connect({ name: 'HUSH_CAPTURE' }); port.onMessage.addListener(() => resolve('allowed')); port.onDisconnect.addListener(() => { void chrome.runtime.lastError; resolve('denied'); }); port.postMessage({ type: 'START', tabId: 1 }); })`,
    awaitPromise: true, returnByValue: true,
  });
  expect(capturePortResult.result.value).toBe("denied");
  await cdp.detach();
});
