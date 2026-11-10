import { test, expect, chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Use raw, page-only CDP: attaching a debugger to the worker masks idle shutdown.
class PageOnlyCDP {
  private serial = 0;
  private pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  private handlers = new Map<string, Set<(params: any, session?: string) => void>>();
  constructor(private wire: WebSocket) {
    wire.addEventListener("message", event => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const waiter = this.pending.get(message.id); this.pending.delete(message.id);
        if (waiter) message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
      } else for (const handler of this.handlers.get(message.method) ?? []) handler(message.params, message.sessionId);
    });
    wire.addEventListener("close", () => this.rejectPending());
  }
  private rejectPending() {
    for (const waiter of this.pending.values()) waiter.reject(new Error("Synthetic CDP connection closed"));
    this.pending.clear();
  }
  close() { this.rejectPending(); this.wire.close(); }
  on(method: string, handler: (params: any, session?: string) => void) {
    const handlers = this.handlers.get(method) ?? new Set(); handlers.add(handler); this.handlers.set(method, handlers);
    return () => { handlers.delete(handler); };
  }
  wait(methods: string[], predicate: (params: any, session?: string) => boolean, timeout = 30_000): Promise<any> {
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); for (const remove of removers) remove(); };
      const removers = methods.map(method => this.on(method, (params, session) => { if (predicate(params, session)) { cleanup(); resolve(params); } }));
      const timer = setTimeout(() => { cleanup(); reject(new Error(`Synthetic event timed out: ${methods.join(", ")}`)); }, timeout);
    });
  }
  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Synthetic CDP timed out: ${method}`)); }, method === "Runtime.evaluate" ? 100_000 : 30_000);
      this.pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      this.wire.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  async evaluate(session: string, expression: string): Promise<any> {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, session);
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  }
  async navigate(session: string, url: string) {
    await Promise.all([this.wait(["Page.domContentEventFired"], (_params, source) => source === session), this.send("Page.navigate", { url }, session)]);
  }
  waitUI(session: string, predicate: string) {
    return this.evaluate(session, `new Promise((resolve, reject) => {
      const check = () => { if ((${predicate})()) { observer.disconnect(); clearTimeout(timer); resolve(true); } };
      const observer = new MutationObserver(check);
      const timer = setTimeout(() => { observer.disconnect(); reject(new Error('Synthetic UI wait timed out: ' + location.href)); }, 20000);
      observer.observe(document.documentElement, {subtree:true, childList:true, attributes:true, characterData:true}); check();
    })`);
  }
}

test("quiet image capture outlives worker idle shutdown without a worker debugger, then releases the worker", async () => {
  test.setTimeout(150_000);
  const extension = await realpath(resolve("dist"));
  const extensionId = createHash("sha256").update(extension).digest("hex").slice(0, 32).replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
  const workerURL = `chrome-extension://${extensionId}/background.js`;
  const fixture = await readFile(resolve("tests/browser/fixtures/gemini.html"), "utf8");
  const profile = await mkdtemp(join(tmpdir(), "hush-lifecycle-"));
  let browser: ReturnType<typeof spawn> | undefined, cdp: PageOnlyCDP | undefined;
  let workerAttached = false, closing = false, routingError: unknown;
  try {
    browser = spawn(chromium.executablePath(), ["--headless=new", "--no-sandbox", "--no-first-run", "--use-mock-keychain", "--password-store=basic",
      "--disable-search-engine-choice-screen", "--disable-component-update", "--disable-default-apps", "--disable-sync", "--disable-background-networking",
      "--disable-background-timer-throttling", "--disable-features=OptimizationHints,NetworkTimeServiceQuerying,AimEnabled", "--remote-debugging-port=0",
      `--user-data-dir=${profile}`, `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
    const endpoint = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Synthetic browser startup timed out")), 20_000);
      let output = "";
      browser!.stderr!.on("data", chunk => { output = (output + chunk).slice(-8192); const match = output.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) { clearTimeout(timer); resolve(match[1]!); } });
      browser!.once("exit", () => { clearTimeout(timer); reject(new Error("Synthetic browser exited during startup")); });
      browser!.once("error", error => { clearTimeout(timer); reject(error); });
    });
    const wire = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => { wire.addEventListener("open", () => resolve(), { once: true }); wire.addEventListener("error", reject, { once: true }); });
    const client = cdp = new PageOnlyCDP(wire);
    for (const method of ["Target.targetCreated", "Target.targetInfoChanged"]) client.on(method, ({ targetInfo }) => { if (targetInfo.type === "service_worker" && targetInfo.attached) workerAttached = true; });
    const ready = client.wait(["Target.targetCreated", "Target.targetInfoChanged"], ({ targetInfo }) => targetInfo.url === workerURL);
    await client.send("Target.setDiscoverTargets", { discover: true });
    const { targetInfo: worker } = await ready;
    const destroyed = new Set<string>(); client.on("Target.targetDestroyed", ({ targetId }) => { destroyed.add(targetId); });
    const page = async (url: string, intercept = false) => {
      const { targetId } = await client.send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
      await client.send("Page.enable", {}, sessionId); await client.send("Runtime.enable", {}, sessionId);
      if (intercept) {
        client.on("Fetch.requestPaused", (params, session) => {
          if (session === sessionId) void client.send("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 200,
            responseHeaders: [{ name: "Content-Type", value: "text/html" }], body: Buffer.from(`<!doctype html><title>Google Gemini</title>${fixture}`).toString("base64") }, sessionId).catch(error => { if (!closing) routingError = error; });
        });
        await client.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
      }
      await client.send("Page.addScriptToEvaluateOnNewDocument", { source: `if(location.protocol==='chrome-extension:') Object.defineProperty(navigator,'credentials',{configurable:true,value:{get:async()=>{throw new Error('Real credentials forbidden in synthetic test')},create:async()=>{throw new Error('Real credentials forbidden in synthetic test')}}});` }, sessionId);
      await client.navigate(sessionId, url); return sessionId as string;
    };
    const source = await page("https://gemini.google.com/app", true);
    await client.waitUI(source, `() => !!document.querySelector('#quiet-vault-button')`);
    await client.evaluate(source, `(async () => {
      const canvas=document.createElement('canvas'); canvas.width=32; canvas.height=32; const ctx=canvas.getContext('2d'); ctx.fillStyle='#2277aa'; ctx.fillRect(0,0,32,32);
      const region=document.querySelector('user-query-content .file-preview-container');
      region.innerHTML='<user-query-file-carousel><div class="scrollable-area"><div></div></div></user-query-file-carousel>';
      for(let i=0;i<5;i++){const card=document.createElement('user-query-file-preview');card.innerHTML='<div class="file-preview-container"><button class="preview-image-button"><img class="preview-image" alt="Synthetic upload"></button></div>';region.querySelector('.scrollable-area > div').append(card);const image=card.querySelector('img');image.src=canvas.toDataURL();await image.decode();}
    })()`);
    const vault = await page(`chrome-extension://${extensionId}/vault.html?view=full`);
    await client.waitUI(vault, `() => !!document.querySelector('#auth-submit') && !document.querySelector('#auth-submit').disabled`);
    const tabId = await client.evaluate(vault, `(async () => (await chrome.tabs.query({url:'https://gemini.google.com/*'}))[0].id)()`);
    await client.navigate(vault, `chrome-extension://${extensionId}/vault.html?view=full&sourceTab=${tabId}`);
    await client.waitUI(vault, `() => !document.querySelector('#auth-submit').disabled && document.querySelector('#auth-submit').textContent==='Create vault'`);
    await client.evaluate(vault, `(() => {document.querySelector('#passphrase').value='synthetic lifecycle passphrase';document.querySelector('#confirmation').value='synthetic lifecycle passphrase';document.querySelector('#auth-form').requestSubmit();})()`);
    await client.waitUI(vault, `() => document.querySelector('#lock-state')?.textContent==='UNLOCKED' && !document.querySelector('#capture').disabled`);
    await client.evaluate(vault, `(async () => {await chrome.scripting.executeScript({target:{tabId:${tabId}},func:()=>{
      const original=HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob=function(callback,type){const canvas=this;setTimeout(()=>original.call(canvas,callback,type),4000);};
    }});})()`);
    const result = await client.evaluate(vault, `new Promise(resolve => {
      const start=performance.now();
      const finish=result=>{observer.disconnect();clearTimeout(timer);resolve({...result,elapsedMs:Math.round(performance.now()-start)});};
      const observer=new MutationObserver(()=>{
        const notice=document.querySelector('#notice').textContent;
        if(document.querySelectorAll('#preview-content img').length===5) finish({outcome:'preview',images:5});
        else if(notice && document.querySelector('#capture-progress').hidden) finish({outcome:'error',error:notice});
      });
      const timer=setTimeout(()=>finish({outcome:'timeout'}),90000);
      observer.observe(document.body,{subtree:true,childList:true,attributes:true,characterData:true});document.querySelector('#capture').click();
    })`);
    expect(result).toMatchObject({ outcome: "preview", images: 5 }); expect(result.elapsedMs).toBeGreaterThan(35_000);
    expect(destroyed.has(worker.targetId)).toBe(false); expect(workerAttached).toBe(false); expect(routingError).toBeUndefined();
    expect(await client.evaluate(vault, `(async()=>((await chrome.storage.local.get('quietVault')).quietVault.records.length))()`)).toBe(0);
    await client.wait(["Target.targetDestroyed"], ({ targetId }) => targetId === worker.targetId, 50_000);
    expect(workerAttached).toBe(false);
    expect(await client.evaluate(vault, `document.querySelectorAll('#preview-content img').length`)).toBe(5);
  } finally {
    closing = true; cdp?.close();
    if (browser && browser.exitCode === null && browser.signalCode === null) {
      const exited = new Promise<void>(resolve => browser!.once("exit", () => resolve())); browser.kill("SIGTERM");
      const kill = setTimeout(() => browser!.kill("SIGKILL"), 5000); await exited; clearTimeout(kill);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
