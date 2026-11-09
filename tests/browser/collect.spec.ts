import { test, expect, chromium } from "@playwright/test";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

// Direct source-level collector tests, in disposable synthetic pages. The full
// extension suite separately checks ports, locking, preview/save and permissions.
let browser: Browser;
let context: BrowserContext;
let bundle: string;
let fixture: string;
test.beforeAll(async () => {
  fixture = await readFile("tests/browser/fixtures/chatgpt-dil.html", "utf8");
  const output = await build({ stdin: { contents: `import { collectConversation } from './src/collect';
    import { captureFrame } from './src/adapters';
    import { createMessageFormatter, formattedMessage } from './src/formatting';
    import { describeLayout, readCaptureDiagnostic } from './src/capture-diagnostic';
    globalThis.probe = { collectConversation, captureFrame, createMessageFormatter, formattedMessage, describeLayout, readCaptureDiagnostic };`, resolveDir: resolve("."), loader: "ts" },
    bundle: true, write: false, format: "iife", platform: "browser", target: "chrome127" });
  bundle = output.outputFiles[0]!.text;
  browser = await chromium.launch({ headless: true, channel: "chromium" });
});
test.beforeEach(async () => {
  context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html><html><head><style>body{margin:0;font:16px Arial}main{width:800px;margin:auto}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden}p,pre{margin:8px 0}</style></head><body><main>${fixture}</main></body></html>` }));
});
test.afterEach(async () => { await context.close(); });
test.afterAll(async () => { await browser.close(); });

async function chat(turns = 1, height = 300, virtual = false, latency = 0): Promise<Page> {
  const page = await context.newPage();
  await page.goto("https://chatgpt.com/?temporary-chat=true");
  await page.addScriptTag({ content: bundle });
  await page.evaluate(({ turns, height, virtual, latency }) => {
    const main = document.querySelector("main")!;
    const template = main.querySelector("[data-talvt-turn-state]")!.cloneNode(true) as HTMLElement;
    const pane = document.createElement("div"); pane.id = "history";
    pane.style.cssText = "height:640px;overflow:auto;overflow-anchor:none"; main.replaceChildren(pane);
    const render = () => {
      const start = virtual ? Math.max(0, Math.floor(pane.scrollTop / height) - 1) : 0;
      const end = virtual ? Math.min(turns, start + 5) : turns;
      const before = document.createElement("div"); before.style.height = `${start * height}px`;
      const after = document.createElement("div"); after.style.height = `${(turns - end) * height}px`;
      const nodes: HTMLElement[] = [before];
      for (let i = start; i < end; i++) {
        const turn = template.cloneNode(true) as HTMLElement;
        turn.style.cssText = `height:${height}px;box-sizing:border-box`;
        for (const node of turn.querySelectorAll("[data-chatgpt-search-unit-key]")) node.setAttribute("data-chatgpt-search-unit-key", `${i}-${node.getAttribute("data-chatgpt-search-unit-key")}`);
        turn.querySelector("[data-chatgpt-selection-message-id]")!.setAttribute("data-chatgpt-selection-message-id", `reply-${i}`);
        turn.querySelector("[data-user-message-bubble] .whitespace-pre-wrap")!.textContent = i === 2 || i === 3 ? "Repeated question" : `Question ${i}`;
        turn.querySelector("[data-dil-message-id]")!.innerHTML = `<p>Reply ${i}</p><pre><code class="language-js">  const n = ${i};\n</code></pre>`;
        nodes.push(turn);
      }
      pane.replaceChildren(...nodes, after);
    };
    let timer: ReturnType<typeof setTimeout>;
    if (virtual) pane.addEventListener("scroll", () => { clearTimeout(timer); timer = setTimeout(render, latency); });
    render(); pane.scrollTop = pane.scrollHeight; render();
    const scroll = pane.scrollTo.bind(pane);
    (window as any).steps = 0;
    pane.scrollTo = (...args: any[]) => { (window as any).steps++; scroll(...args as [ScrollToOptions]); };
  }, { turns, height, virtual, latency });
  return page;
}
async function collect(page: Page) {
  return page.evaluate(async () => {
    const controller = new AbortController(); (window as any).cancelCapture = () => controller.abort();
    const start = performance.now();
    try {
      const result = await (window as any).probe.collectConversation(document, controller.signal, () => {});
      return { ok: true, result, error: "", elapsed: performance.now() - start, steps: (window as any).steps };
    } catch (error) { return { ok: false, result: null, error: (error as Error).message, diagnostic: (error as any).diagnostic ?? null, elapsed: performance.now() - start, steps: (window as any).steps }; }
  });
}

test("layout diagnostics distinguish timeout, disappearance, text change and hidden witnesses without relaxing capture", async () => {
  for (const action of ["timeout", "remove", "change", "hide", "hide-empty"] as const) {
    const page = await chat();
    const result = await page.evaluate(async action => {
      const node = document.querySelector("[data-dil-message-id]")!;
      const marker = node.getAttribute("data-dil-message-id")!;
      node.removeAttribute("data-dil-message-id");
      const witness = node.querySelector("p")!.firstChild!;
      if (action !== "timeout") setTimeout(() => {
        if (action === "remove") node.remove();
        if (action === "change") witness.textContent = "Changed synthetic private reply";
        if (action === "hide" || action === "hide-empty") {
          for (const child of Array.from(node.children)) (child as HTMLElement).hidden = true;
          // With no readable replacement the existing empty-message guard keeps
          // retrying; with a readable replacement the witness-coverage guard fires.
          if (action === "hide") { const p = document.createElement("p"); p.textContent = "A different supported reply"; node.append(p); }
          node.setAttribute("data-dil-message-id", marker);
        }
      }, 100);
      try { await (window as any).probe.collectConversation(document, new AbortController().signal, () => {}); return null; }
      catch (error) { return { error: (error as Error).message, diagnostic: (error as any).diagnostic }; }
    }, action);
    expect(result?.error).toContain("unsupported speaker or message layout");
    expect(result?.diagnostic.phase).toBe("starting");
    expect(result?.diagnostic.reason).toBe(action === "timeout" || action === "hide-empty" ? "retry-limit" : action === "hide" ? "witness-not-captured" : "witness-lost-or-changed");
    expect(result?.diagnostic.witnesses[action === "remove" ? "disconnected" : action === "change" ? "changed" : action === "hide" ? "notCaptured" : "total"]).toBeGreaterThan(0);
    expect(result?.diagnostic.initial.tree[0].element.markers).toContain("live-turn");
    const wire = JSON.stringify(result?.diagnostic);
    expect(wire).not.toMatch(/Question|Reply|Changed synthetic|chatgpt\.com|reply-0/);
    expect(await page.evaluate(value => (window as any).probe.readCaptureDiagnostic(value) !== null, result?.diagnostic)).toBe(true);
    await page.close();
  }
});

test("diagnostic shapes are bounded and never copy private text, IDs, attribute names or values", async () => {
  const page = await chat();
  const shape = await page.evaluate(() => {
    const root = document.createElement("div"); root.setAttribute("data-talvt-turn-state", "PRIVATE-STATE");
    root.id = "PRIVATE-ID"; root.className = "PRIVATE-CLASS"; root.setAttribute("data-private-name", "PRIVATE-VALUE");
    document.body.append(root);
    const witnesses: Text[] = [];
    let parent: Element = root;
    for (let i = 0; i < 200; i++) {
      const node = document.createElement("private-custom-tag"); parent.append(node); parent = node;
      const text = document.createTextNode("PRIVATE-CONTENT"); node.append(text); witnesses.unshift(text);
    }
    return (window as any).probe.describeLayout(root, witnesses);
  });
  expect(shape.tree).toHaveLength(32); expect(shape.treeTruncated).toBe(true);
  expect(shape.witnessPaths).toHaveLength(4); expect(shape.pathsTruncated).toBe(true);
  expect(shape.witnessPaths.every((path: unknown[]) => path.length === 8)).toBe(true);
  expect(shape.tree[1].element.tag).toBe("other");
  expect(JSON.stringify(shape)).not.toMatch(/PRIVATE|private-custom|data-private/);
});

test("a failed mid-scroll capture reports its phase and restores the original position", async () => {
  const page = await chat(6);
  const original = await page.locator("#history").evaluate(el => el.scrollTop);
  await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>("#history")!;
    const scroll = pane.scrollTo.bind(pane); let once = false;
    pane.scrollTo = (...args: any[]) => {
      if (!once) { once = true; pane.querySelector("[data-dil-message-id]")!.removeAttribute("data-dil-message-id"); }
      scroll(...args as [ScrollToOptions]);
    };
  });
  const result = await collect(page);
  expect(result.diagnostic?.phase).toBe("earlier");
  expect(result.diagnostic?.reason).toBe("retry-limit");
  expect(await page.locator("#history").evaluate(el => el.scrollTop)).toBe(original);
});

test("diagnostic sampling exceptions cannot suppress a capture failure or prevent witnessed recovery", async () => {
  for (const recover of [false, true]) {
    const page = await chat();
    const result = await page.evaluate(async recover => {
      const walker = document.createTreeWalker.bind(document);
      document.createTreeWalker = (root, show, filter) => {
        if (show === NodeFilter.SHOW_ELEMENT) throw new Error("Synthetic diagnostic sampler failure");
        return walker(root, show, filter);
      };
      const node = document.querySelector("[data-dil-message-id]")!;
      const marker = node.getAttribute("data-dil-message-id")!; node.removeAttribute("data-dil-message-id");
      if (recover) setTimeout(() => node.setAttribute("data-dil-message-id", marker), 200);
      try { const result = await (window as any).probe.collectConversation(document, new AbortController().signal, () => {}); return { count: result.snapshot.messages.length, error: "", diagnostic: null }; }
      catch (error) { return { count: 0, error: (error as Error).message, diagnostic: (error as any).diagnostic ?? null }; }
    }, recover);
    expect(result.diagnostic).toBeNull();
    if (recover) { expect(result.count).toBe(2); expect(result.error).toBe(""); }
    else expect(result.error).toContain("unsupported speaker or message layout");
    await page.close();
  }
});

test("transient diagnostic sampler failures cannot fabricate an initial state or relabel recovery", async () => {
  for (const failAt of [1, 2]) {
    const page = await chat();
    const result = await page.evaluate(async failAt => {
      const walker = document.createTreeWalker.bind(document); let samples = 0;
      document.createTreeWalker = (root, show, filter) => {
        if (show === NodeFilter.SHOW_ELEMENT && ++samples === failAt) throw new Error("Synthetic sample failure");
        return walker(root, show, filter);
      };
      document.querySelector("[data-dil-message-id]")!.removeAttribute("data-dil-message-id");
      try { await (window as any).probe.collectConversation(document, new AbortController().signal, () => {}); return null; }
      catch (error) { return { error: (error as Error).message, reason: (error as any).diagnostic?.reason ?? null, samples }; }
    }, failAt);
    expect(result?.error).toContain("unsupported speaker or message layout");
    expect(result?.reason).toBeNull(); expect(result?.samples).toBe(failAt);
    await page.close();
  }
});

test("a direct layout failure after initial acceptance also has a bounded diagnostic", async () => {
  const page = await chat();
  const result = await page.evaluate(async () => {
    try {
      await (window as any).probe.collectConversation(document, new AbortController().signal, () => {
        document.querySelector("[data-dil-message-id]")?.removeAttribute("data-dil-message-id");
      }); return null;
    } catch (error) { return (error as any).diagnostic; }
  });
  expect(result?.reason).toBe("direct"); expect(result?.recoveryMs).toBe(0);
});

test("a temporary incomplete initial hierarchy settles instead of immediately failing", async () => {
  const page = await chat();
  await page.evaluate(() => {
    const node = document.querySelector("[data-dil-message-id]")!;
    const id = node.getAttribute("data-dil-message-id")!; node.removeAttribute("data-dil-message-id");
    setTimeout(() => node.setAttribute("data-dil-message-id", id), 350);
  });
  const result = await collect(page);
  expect(result.error).toBe(""); expect(result.result.snapshot.messages).toHaveLength(2);
});

test("a half-built hierarchy during a scroll is retried without dropping messages", async () => {
  const page = await chat(6);
  await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>("#history")!;
    const scroll = pane.scrollTo.bind(pane); let once = false;
    pane.scrollTo = (...args: any[]) => {
      if (!once) {
        once = true; const node = pane.querySelector("[data-dil-message-id]")!;
        const id = node.getAttribute("data-dil-message-id")!; node.removeAttribute("data-dil-message-id");
        setTimeout(() => node.setAttribute("data-dil-message-id", id), 350);
      }
      scroll(...args as [ScrollToOptions]);
    };
  });
  const result = await collect(page);
  expect(result.error).toBe(""); expect(result.result.snapshot.messages).toHaveLength(12);
  expect(await page.locator("#history").evaluate(el => el.scrollTop)).toBe(1160);
});

test("a fully empty loading window retains the existing longer settling allowance", async () => {
  const page = await chat(6, 600);
  await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>("#history")!;
    const scroll = pane.scrollTo.bind(pane); let once = false;
    pane.scrollTo = (...args: any[]) => {
      if (!once) {
        once = true; const nodes = Array.from(pane.childNodes);
        const spacer = document.createElement("div"); spacer.style.height = `${pane.scrollHeight}px`;
        pane.replaceChildren(spacer);
        setTimeout(() => pane.replaceChildren(...nodes), 1750);
      }
      scroll(...args as [ScrollToOptions]);
    };
  });
  const result = await collect(page);
  expect(result.error).toBe(""); expect(result.result.snapshot.messages).toHaveLength(12);
  expect(result.elapsed).toBeGreaterThan(1750);
});

test("permanently unsupported text still fails, and disappearing unknown content is not skipped", async () => {
  for (const disappear of [false, true]) {
    const page = await chat();
    await page.evaluate(disappear => {
      const node = document.querySelector("[data-dil-message-id]")!; node.removeAttribute("data-dil-message-id");
      if (disappear) setTimeout(() => node.closest("[data-chatgpt-selection-message-id]")!.remove(), 150);
    }, disappear);
    const result = await collect(page);
    expect(result.ok).toBe(false); expect(result.error).toContain("unsupported speaker or message layout");
    expect(result.elapsed).toBeLessThan(3000); await page.close();
  }
});

test("initial-layout recovery remains cancellable and navigation cannot switch the captured chat", async () => {
  for (const action of ["cancel", "navigate"] as const) {
    const page = await chat();
    await page.evaluate(action => {
      document.querySelector("[data-dil-message-id]")!.removeAttribute("data-dil-message-id");
      setTimeout(() => action === "cancel" ? (window as any).cancelCapture() : history.pushState({}, "", "/c/different"), 80);
    }, action);
    const result = await collect(page);
    expect(result.error).toContain(action === "cancel" ? "Capture cancelled" : "conversation changed");
    expect(result.diagnostic).toBeNull();
    await page.close();
  }
});

test("a mode change during initial recovery cannot silently change capture consent", async () => {
  const page = await chat();
  await page.evaluate(() => {
    history.replaceState({}, "", "/");
    const toggle = document.createElement("button"); toggle.textContent = "Temporary chat";
    toggle.setAttribute("aria-pressed", "true"); document.body.prepend(toggle);
    const node = document.querySelector("[data-dil-message-id]")!;
    const marker = node.getAttribute("data-dil-message-id")!; node.removeAttribute("data-dil-message-id");
    setTimeout(() => toggle.setAttribute("aria-pressed", "false"), 80);
    setTimeout(() => node.setAttribute("data-dil-message-id", marker), 350);
  });
  expect((await collect(page)).error).toContain("chat mode changed");
});

test("trusted user input also cancels the initial layout-recovery wait", async () => {
  const page = await chat();
  await page.evaluate(() => document.querySelector("[data-dil-message-id]")!.removeAttribute("data-dil-message-id"));
  const pending = collect(page);
  await expect.poll(() => page.evaluate(() => typeof (window as any).cancelCapture)).toBe("function");
  await page.mouse.click(20, 20);
  expect((await pending).error).toContain("chat was used");
});

test("streaming is not treated as a recoverable layout error", async () => {
  const page = await chat();
  await page.evaluate(() => { const stop = document.createElement("button"); stop.dataset.testid = "stop-button"; stop.textContent = "Stop"; document.body.append(stop); });
  expect((await collect(page)).error).toContain("still streaming");
});

test("fully mounted tall chats use fewer steps and avoid the old ten-second delay", async () => {
  const page = await chat(6, 600);
  const result = await collect(page);
  expect(result.error).toBe(""); expect(result.result.snapshot.messages).toHaveLength(12);
  expect(result.steps).toBeLessThanOrEqual(16);
  expect(result.elapsed).toBeLessThan(7500);
});

test("slow virtualized mounts retain all messages, repeats, formatting and scroll position", async () => {
  test.setTimeout(60_000);
  const page = await chat(10, 340, true, 500);
  const original = await page.locator("#history").evaluate(el => el.scrollTop);
  const result = await collect(page);
  expect(result.error).toBe(""); expect(result.result.snapshot.messages).toHaveLength(20);
  expect(result.result.snapshot.messages.filter((m: any) => m.content === "Repeated question")).toHaveLength(2);
  expect(result.result.snapshot.messages[19].content).toContain("  const n = 9;");
  expect(await page.locator("#history").evaluate(el => el.scrollTop)).toBe(original);
});

test("blank padding is settled conservatively without claiming that it contains messages", async () => {
  const page = await chat(3, 600);
  await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>("#history")!;
    const padding = document.createElement("div"); padding.style.height = "500px"; pane.prepend(padding);
    pane.scrollTop = pane.scrollHeight;
  });
  const result = await collect(page);
  expect(result.error).toBe(""); expect(result.result.snapshot.messages).toHaveLength(6);
});

test("capture-local reuse detects formatting, link, CSS visibility and node replacement changes", async () => {
  const page = await chat();
  const result = await page.evaluate(() => {
    const { createMessageFormatter, formattedMessage } = (window as any).probe;
    const format = createMessageFormatter();
    const node = document.createElement("div");
    node.innerHTML = '<p><strong>Same text</strong> <a href="https://example.test/one">link</a><span class="hide-later"> secret</span></p>';
    document.body.append(node);
    const first = format(node, "assistant");
    const reused = format(node, "assistant") === first;
    node.querySelector("strong")!.outerHTML = "<em>Same text</em>";
    const changedFormat = format(node, "assistant");
    node.querySelector("a")!.href = "https://example.test/two";
    const changedLink = format(node, "assistant");
    const style = document.createElement("style"); document.head.append(style);
    // CSSOM changes do not produce a DOM mutation on the captured subtree.
    style.sheet!.insertRule(".hide-later { display: none }");
    const changedVisibility = format(node, "assistant");
    const replacement = node.cloneNode(true) as Element; node.replaceWith(replacement);
    return { reused, different: first.content !== changedFormat.content && changedFormat.content !== changedLink.content,
      hidden: !changedVisibility.content.includes("secret"), matchesFresh: JSON.stringify(changedVisibility) === JSON.stringify(formattedMessage(replacement, "assistant")),
      replacementFresh: format(replacement, "assistant") !== changedVisibility };
  });
  expect(result).toEqual({ reused: true, different: true, hidden: true, matchesFresh: true, replacementFresh: true });
});

test("verification rejects changed formatting instead of reusing an older cached message", async () => {
  const page = await chat(6);
  const error = await page.evaluate(async () => {
    let changed = false;
    try {
      await (window as any).probe.collectConversation(document, new AbortController().signal, (progress: any) => {
        if (progress.phase === "verifying" && !changed) {
          changed = true; const p = document.querySelector("[data-dil-message-id] p")!;
          p.innerHTML = `<strong>${p.textContent}</strong>`;
        }
      }); return "";
    } catch (error) { return (error as Error).message; }
  });
  expect(error).toContain("message changed");
});

test("a large step that loses identity overlap backs up and refines instead of skipping a window", async () => {
  test.setTimeout(60_000);
  const page = await chat(1);
  await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>("#history")!;
    const template = pane.querySelector<HTMLElement>("[data-talvt-turn-state]")!.cloneNode(true) as HTMLElement;
    // Deliberate geometry stress model, NOT a claimed live ChatGPT layout:
    // six overlapping 300px boxes, 100px apart. Some 85% steps lose all IDs,
    // while smaller steps preserve overlap. The total extent remains stable.
    const render = () => {
      const extent = document.createElement("div"); extent.style.cssText = "height:2600px;position:relative";
      const start = Math.floor(pane.scrollTop / 100);
      for (let i = start; i < Math.min(24, start + 6); i++) {
        const turn = template.cloneNode(true) as HTMLElement;
        turn.style.cssText = `position:absolute;top:${i * 100}px;height:300px;width:100%`;
        for (const node of turn.querySelectorAll("[data-chatgpt-search-unit-key]")) node.setAttribute("data-chatgpt-search-unit-key", `${i}-${node.getAttribute("data-chatgpt-search-unit-key")}`);
        turn.querySelector("[data-chatgpt-selection-message-id]")!.setAttribute("data-chatgpt-selection-message-id", `window-${i}`);
        turn.querySelector("[data-user-message-bubble] .whitespace-pre-wrap")!.textContent = `Question ${i}`;
        turn.querySelector("[data-dil-message-id]")!.innerHTML = `<p>Reply ${i}</p>`;
        extent.append(turn);
      }
      pane.replaceChildren(extent);
    };
    render(); pane.scrollTop = pane.scrollHeight; render(); pane.addEventListener("scroll", render);
    const scroll = pane.scrollTo.bind(pane);
    (window as any).positions = [];
    pane.scrollTo = (...args: any[]) => { (window as any).positions.push(args[0].top); scroll(...args as [ScrollToOptions]); };
  });
  const result = await collect(page);
  expect(result.error).toBe(""); expect(result.result.snapshot.messages).toHaveLength(48);
  const positions: number[] = await page.evaluate(() => (window as any).positions);
  const firstTop = positions.indexOf(0);
  expect(firstTop).toBeGreaterThan(0);
  expect(positions.slice(1, firstTop).some((value, i) => value > positions[i]!)).toBe(true);
});

test("late prepended history and its scroll-anchor movement are collected and verified", async () => {
  const page = await chat(3, 340);
  await page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>("#history")!; pane.scrollTop = 0;
    setTimeout(() => {
      const earlier = pane.querySelector<HTMLElement>("[data-talvt-turn-state]")!.cloneNode(true) as HTMLElement;
      for (const node of earlier.querySelectorAll("[data-chatgpt-search-unit-key]")) node.setAttribute("data-chatgpt-search-unit-key", `earlier-${node.getAttribute("data-chatgpt-search-unit-key")}`);
      earlier.querySelector("[data-chatgpt-selection-message-id]")!.setAttribute("data-chatgpt-selection-message-id", "earlier-reply");
      earlier.querySelector("[data-user-message-bubble] .whitespace-pre-wrap")!.textContent = "Earlier question";
      earlier.querySelector("[data-dil-message-id]")!.innerHTML = "<p>Earlier reply</p>";
      pane.prepend(earlier); pane.scrollTop += 340;
    }, 500);
  });
  const result = await collect(page);
  expect(result.error).toBe(""); expect(result.result.snapshot.messages).toHaveLength(8);
  expect(result.result.snapshot.messages[0].content).toBe("Earlier question");
  expect(await page.locator("#history").evaluate(el => el.scrollTop)).toBe(0);
});
