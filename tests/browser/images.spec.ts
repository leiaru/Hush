import { test, expect, chromium } from "@playwright/test";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { syntheticImage } from "../helpers/images";
let browser: Browser, context: BrowserContext, page: Page, bundle: string, fixture: string, stylesheet: string;
const image = syntheticImage(160, 120);
test.beforeAll(async () => {
  fixture = await readFile("tests/browser/fixtures/gemini.html", "utf8");
  stylesheet = await readFile("public/vault.css", "utf8");
  bundle = (await build({ stdin: { contents: 'import { collectConversation } from "./src/collect"; import { clearConversation, renderConversation } from "./src/render"; window.collect = collectConversation; window.render = renderConversation; window.clearConversation = clearConversation;', resolveDir: resolve(".") }, bundle: true, write: false, platform: "browser", format: "iife" })).outputFiles[0]!.text;
  browser = await chromium.launch({ headless: true });
});
test.beforeEach(async () => {
  context = await browser.newContext(); page = await context.newPage();
  await page.route("https://gemini.google.com/**", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><title>Gemini</title>${fixture}` }));
  await page.goto("https://gemini.google.com/app"); await page.addScriptTag({ content: bundle });
});
test.afterEach(async () => { await context.close(); });
test.afterAll(async () => { await browser.close(); });
async function attach(count = 2, imageOnly = false, revoked = false, data = image.data) {
  await page.evaluate(async ({ count, imageOnly, revoked, data }) => {
    const region = document.querySelector("user-query-content .file-preview-container")!;
    region.innerHTML = '<user-query-file-carousel><div class="scrollable-area"><div></div></div></user-query-file-carousel>';
    const list = region.querySelector(".scrollable-area > div")!;
    for (let index = 0; index < count; index++) {
      const card = document.createElement("user-query-file-preview");
      card.innerHTML = '<div class="file-preview-container"><button class="preview-image-button"><img class="preview-image" alt="Uploaded image preview"></button></div>';
      const img = card.querySelector("img")!;
      let source = `data:image/png;base64,${data}`;
      if (revoked) source = URL.createObjectURL(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: "image/png" }));
      img.src = source; list.append(card); await img.decode();
      if (revoked) URL.revokeObjectURL(source);
    }
    if (imageOnly) document.querySelector(".query-text")!.remove();
  }, { count, imageOnly, revoked, data });
}
async function capture() {
  return page.evaluate(async () => {
    try { return { ok: true, ...(await (window as any).collect(document, new AbortController().signal, () => {})) }; }
    catch (error) { return { ok: false, error: (error as Error).message }; }
  });
}
async function renderSnapshot(snapshot: unknown): Promise<void> {
  await page.addStyleTag({ content: stylesheet });
  await page.evaluate(snapshot => {
    const container = document.createElement("div"); container.id = "rendered-snapshot";
    container.style.cssText = "position:fixed;top:20px;left:20px;width:380px;height:300px;overflow:auto;background:white;z-index:10";
    document.body.append(container); (window as any).render(container, snapshot, "gemini");
    (window as any).initialImageLayout = { scrollHeight: container.scrollHeight, imageHeight: container.querySelector("img")?.getBoundingClientRect().height };
  }, snapshot);
}
async function visitRenderedImages(): Promise<{ count: number; loaded: boolean }> {
  const images = page.locator("#rendered-snapshot img"); const count = await images.count(); let loaded = true;
  for (let index = 0; index < count; index++) {
    const image = images.nth(index);
    await image.evaluate(image => image.scrollIntoView({ block: "center" }));
    await expect(image).toHaveAttribute("src", /^data:image\/png;base64,/);
    loaded &&= await image.evaluate(async node => { const image = node as HTMLImageElement; await image.decode(); return image.naturalWidth === 160 && image.naturalHeight === 120; });
  }
  return { count, loaded };
}

for (const imageOnly of [false, true]) test(`Gemini ${imageOnly ? "image-only" : "mixed"} capture preserves repeated local pixel copies with no fetch or source URLs`, async () => {
  await attach(2, imageOnly, true);
  await page.evaluate(() => { window.fetch = () => { throw new Error("Capture must not fetch"); }; });
  const result = await capture(); expect(result.ok).toBe(true);
  expect(result.coverage).toBe("loaded"); expect(result.snapshot.version).toBe(3);
  expect(result.snapshot.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
  const [user, assistant] = result.snapshot.messages;
  expect(user.attachments).toHaveLength(2); expect(user.attachments[0]).toEqual(user.attachments[1]);
  expect(user.attachments[0]).toMatchObject({ width: 160, height: 120, mime: "image/png" });
  expect(assistant.attachments).toEqual([]); expect(JSON.stringify(result.snapshot)).not.toMatch(/blob:|Uploaded image preview/);
  expect(!!user.content).toBe(!imageOnly);
  await renderSnapshot(result.snapshot);
  expect(await visitRenderedImages()).toEqual({ count: 2, loaded: true });
  const savedImage = page.locator("#rendered-snapshot img").first();
  await savedImage.scrollIntoViewIfNeeded(); await expect(savedImage).toHaveAttribute("src", /^data:image\/png;base64,/);
  const rendered = await page.evaluate(async () => {
    const container = document.getElementById("rendered-snapshot")!;
    const source = document.querySelector<HTMLImageElement>("img.preview-image")!, saved = container.querySelector("img")!;
    await saved.decode();
    const pixels = (img: HTMLImageElement) => {
      const canvas = document.createElement("canvas"); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d")!; ctx.drawImage(img, 0, 0); return Array.from(ctx.getImageData(0, 0, canvas.width, canvas.height).data);
    };
    return { same: JSON.stringify(pixels(source)) === JSON.stringify(pixels(saved)), count: container.querySelectorAll("img").length };
  });
  expect(rendered).toEqual({ same: true, count: 2 });
});

for (const [count, imageOnly] of [[33, false], [64, false], [64, true], [65, false], [128, false], [128, true]] as const) test(`Gemini captures and renders all ${count} images in ${imageOnly ? "image-only" : "mixed"} turns`, async () => {
  test.setTimeout(60_000);
  await attach(count, imageOnly);
  const result = await capture(); expect(result.ok).toBe(true);
  expect(result.snapshot.messages[0].attachments).toHaveLength(count);
  expect(result.snapshot.messages[0].attachments.every((attachment: unknown) => JSON.stringify(attachment) === JSON.stringify(result.snapshot.messages[0].attachments[0]))).toBe(true);
  await renderSnapshot(result.snapshot);
  expect(await visitRenderedImages()).toEqual({ count, loaded: true });
});

for (const change of ["unloaded", "unknown-card", "extra-image", "assistant-image", "dimensions", "count"] as const) test(`Gemini image capture fails closed on ${change}`, async () => {
  await attach(change === "count" ? 129 : 1);
  await page.evaluate(change => {
    const image = document.querySelector("img.preview-image")!;
    if (change === "unloaded") Object.defineProperty(image, "complete", { value: false });
    if (change === "dimensions") Object.defineProperty(image, "naturalWidth", { value: 9000 });
    if (change === "unknown-card") document.querySelector("user-query-file-preview")!.innerHTML = '<button>Unsupported document attachment</button>';
    if (change === "extra-image") document.querySelector("user-query-content")!.append(image.cloneNode(true));
    if (change === "assistant-image") document.querySelector(".markdown")!.append(image.cloneNode(true));
  }, change);
  const result = await capture(); expect(result.ok).toBe(false); expect(result.snapshot).toBeUndefined();
  if (change === "count") expect(result.error).toContain("128-image limit");
});

const readerBody = (count = 10) => ({ version: 3, sourceUrl: "https://gemini.google.com/app", messages: [
  { role: "user", format: "plain", content: "", attachments: Array(count).fill(image) },
] });

test("reader images load only near the clipped viewport, release sources after scrolling away and preserve layout", async () => {
  const requests: string[] = []; page.on("request", request => { if (/^https?:/.test(request.url())) requests.push(request.url()); });
  await renderSnapshot(readerBody());
  const images = page.locator("#rendered-snapshot img"), first = images.first(), last = images.last();
  await expect(first).toHaveAttribute("src", /^data:image\/png;base64,/);
  await first.evaluate(img => (img as HTMLImageElement).decode());
  await expect(last).not.toHaveAttribute("src");
  expect(await page.locator("#rendered-snapshot img[src]").count()).toBeLessThan(4);
  const initial = await page.evaluate(() => (window as any).initialImageLayout);
  expect(initial.imageHeight).toBeGreaterThan(0);
  expect(await page.locator("#rendered-snapshot").evaluate(element => element.scrollHeight)).toBe(initial.scrollHeight);
  await last.scrollIntoViewIfNeeded(); await expect(last).toHaveAttribute("src", /^data:image\/png;base64,/);
  await last.evaluate(img => (img as HTMLImageElement).decode());
  await expect(first).not.toHaveAttribute("src");
  expect(await page.locator("#rendered-snapshot").evaluate(element => element.scrollHeight)).toBe(initial.scrollHeight);
  await first.scrollIntoViewIfNeeded(); await expect(first).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(last).not.toHaveAttribute("src");
  await page.locator("#rendered-snapshot").evaluate(element => { element.style.top = "2000px"; });
  await expect(page.locator("#rendered-snapshot img[src]")).toHaveCount(0);
  await page.locator("#rendered-snapshot").evaluate(element => { element.style.position = "absolute"; });
  await first.scrollIntoViewIfNeeded(); await expect(first).toHaveAttribute("src", /^data:image\/png;base64,/);
  expect(requests).toEqual([]);
});

for (const action of ["clear", "replace", "expire"] as const) test(`deferred image callbacks cannot revive sources after ${action}`, async () => {
  await page.evaluate(() => {
    (window as any).imageObservers = [];
    (window as any).IntersectionObserver = class {
      callback: any; targets: Element[] = []; disconnected = false;
      constructor(callback: any) { this.callback = callback; (window as any).imageObservers.push(this); }
      observe(target: Element) { this.targets.push(target); }
      disconnect() { this.disconnected = true; }
    };
  });
  await renderSnapshot(readerBody(2));
  const result = await page.evaluate(({ action, next }) => {
    const container = document.getElementById("rendered-snapshot")!;
    const old = (window as any).imageObservers[0], oldImage = old.targets[0] as HTMLImageElement;
    old.callback([{ target: oldImage, isIntersecting: true }]);
    const loaded = oldImage.hasAttribute("src"), lateError = oldImage.onerror;
    if (action === "clear") (window as any).clearConversation(container);
    if (action === "replace") (window as any).render(container, next, "gemini");
    if (action === "expire") {
      let allowed = true;
      (window as any).render(container, next, "gemini", () => allowed);
      const pending = (window as any).imageObservers[1], target = pending.targets[0];
      pending.callback([{ target, isIntersecting: true }]);
      allowed = false; pending.callback([{ target, isIntersecting: true }]);
      allowed = true; pending.callback([{ target, isIntersecting: true }]);
    }
    old.callback([{ target: oldImage, isIntersecting: true }]);
    lateError?.call(oldImage, new Event("error"));
    return { loaded, disconnected: old.disconnected, oldSource: oldImage.hasAttribute("src"),
      handlerCleared: oldImage.onload === null && oldImage.onerror === null,
      currentImages: container.querySelectorAll("img").length, currentSources: container.querySelectorAll("img[src]").length,
      visibleErrors: container.querySelectorAll(".image-error:not([hidden])").length };
  }, { action, next: readerBody(1) });
  expect(result).toEqual({ loaded: true, disconnected: true, oldSource: false, handlerCleared: true,
    currentImages: action === "clear" ? 0 : 1, currentSources: 0, visibleErrors: 0 });
});

test("preview and reader image observers dispose independently and image errors stay explicit", async () => {
  await renderSnapshot(readerBody(2));
  await page.evaluate(body => {
    const second = document.createElement("div"); second.id = "second-reader";
    second.style.cssText = "position:fixed;top:20px;left:440px;width:380px;height:300px;overflow:auto";
    document.body.append(second); (window as any).render(second, body, "gemini");
  }, readerBody(2));
  const first = page.locator("#rendered-snapshot img").first(), second = page.locator("#second-reader img").first();
  await expect(first).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(second).toHaveAttribute("src", /^data:image\/png;base64,/);
  await second.evaluate(img => (img as HTMLImageElement).decode());
  await second.dispatchEvent("error"); await expect(page.locator("#second-reader .image-error").first()).toBeVisible();
  await second.dispatchEvent("load"); await expect(page.locator("#second-reader .image-error").first()).toBeHidden();
  await page.locator("#rendered-snapshot").evaluate(container => (window as any).clearConversation(container));
  await expect(page.locator("#rendered-snapshot img")).toHaveCount(0);
  await expect(second).toHaveAttribute("src", /^data:image\/png;base64,/);
});

test("Gemini captures real decoded images above the former aggregate pixel cap without resizing", async () => {
  await attach(9, true, false, syntheticImage(2048, 2048).data);
  const result = await capture(); expect(result.ok).toBe(true);
  expect(result.snapshot.messages[0].attachments).toHaveLength(9);
  expect(result.snapshot.messages[0].attachments.every((image: any) => image.width === 2048 && image.height === 2048)).toBe(true);
});

test("aggregate pixel overflow rejects before allocating capture canvases", async () => {
  await attach(9);
  await page.evaluate(() => {
    for (const image of document.querySelectorAll("img.preview-image")) {
      Object.defineProperty(image, "naturalWidth", { value: 4096 }); Object.defineProperty(image, "naturalHeight", { value: 4096 });
    }
    HTMLCanvasElement.prototype.toBlob = () => { throw new Error("Pixel guard must precede encoding"); };
  });
  const result = await capture(); expect(result.ok).toBe(false); expect(result.error).toContain("128-megapixel");
});

test("cross-origin tainted image pixels are not replaced with remote links or omitted", async () => {
  await attach(1);
  await page.route("https://images.example.test/pixel.png", route => route.fulfill({ contentType: "image/png", body: Buffer.from(image.data, "base64") }));
  await page.evaluate(async () => { const img = document.querySelector<HTMLImageElement>("img.preview-image")!; img.src = "https://images.example.test/pixel.png"; await img.decode(); });
  const result = await capture(); expect(result.ok).toBe(false); expect(result.error).toContain("could not copy");
});

for (const action of ["abort", "text", "remove", "remount", "hide", "mode", "navigate", "reorder"] as const) test(`asynchronous image encoding rejects ${action} and cannot accept a late result`, async () => {
  await attach(2);
  await page.evaluate(() => {
    const original = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function(callback, type) {
      const canvas = this;
      (window as any).releaseImage = () => { HTMLCanvasElement.prototype.toBlob = original; original.call(canvas, callback, type); };
    };
    const controller = new AbortController(); (window as any).abortImage = () => controller.abort();
    (window as any).result = (window as any).collect(document, controller.signal, () => {}).then(() => ({ ok: true }), (error: Error) => ({ ok: false, error: error.message }));
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).releaseImage)).toBe("function");
  await page.evaluate(action => {
    const card = document.querySelector("user-query-file-preview")!;
    if (action === "abort") (window as any).abortImage();
    if (action === "text") document.querySelector(".query-text")!.append("Changed text");
    if (action === "remove") card.remove();
    if (action === "remount") card.replaceWith(card.cloneNode(true));
    if (action === "hide") (card as HTMLElement).style.display = "none";
    if (action === "mode") { document.querySelector(".temporary-chat-header")!.remove(); document.querySelector("infinite-scroller")!.classList.remove("temporary-chat"); }
    if (action === "navigate") history.pushState(null, "", "/app/other");
    if (action === "reorder") card.parentElement!.append(card);
    (window as any).releaseImage();
  }, action);
  const result = await page.evaluate(() => (window as any).result); expect(result.ok).toBe(false); expect(result.error).toMatch(/cancelled|changed/);
});

test("independent pixel verification rejects changing decoded content even without a DOM mutation", async () => {
  await attach(1);
  await page.evaluate(() => {
    const original = CanvasRenderingContext2D.prototype.drawImage; let calls = 0;
    CanvasRenderingContext2D.prototype.drawImage = function(this: CanvasRenderingContext2D, ...args: any[]) {
      (original as any).apply(this, args);
      this.fillStyle = ++calls === 1 ? "red" : "blue"; this.fillRect(0, 0, 4, 4);
    } as typeof original;
  });
  const result = await capture(); expect(result.ok).toBe(false); expect(result.error).toContain("image changed");
});
