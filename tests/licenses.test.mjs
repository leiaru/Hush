import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const text = path => readFile(join(root, path), "utf8");
const notices = await text("THIRD_PARTY_NOTICES.md");
const packages = [...notices.matchAll(/^\| ([\w.@/-]+) \| (\d+\.\d+\.\d+) \| ([\w.-]+) \|$/gm)]
  .map(([, name, version, license]) => ({ name, version, license }));
const licenseFiles = { "punycode.js": "LICENSE-MIT.txt", "uc.micro": "LICENSE.txt" };

function section(title) {
  const value = notices.split(`\n## ${title}\n`)[1]?.split("\n## ")[0];
  assert.ok(value, `Missing notice section: ${title}`);
  return value;
}

test("Hush declares MIT without enabling npm publication", async () => {
  const pkg = JSON.parse(await text("package.json"));
  const lock = JSON.parse(await text("package-lock.json"));
  assert.equal(pkg.license, "MIT");
  assert.equal(pkg.private, true);
  assert.equal(lock.packages[""].license, "MIT");
  assert.match(await text("LICENSE"), /^MIT License\n\nCopyright \(c\) 2026 leiaru\n/);
});

test("notices reproduce complete installed license texts and versions", async () => {
  assert.ok(packages.length > 0, "Missing bundled-package inventory");
  assert.equal(new Set(packages.map(pkg => pkg.name)).size, packages.length);
  for (const { name, version, license } of packages) {
    const folder = `node_modules/${name}`;
    const installed = JSON.parse(await text(`${folder}/package.json`));
    assert.equal(installed.version, version, `Review updated ${name} notices`);
    assert.ok(installed.license === license ||
      (name === "dompurify" && installed.license === "(MPL-2.0 OR Apache-2.0)" && license === "Apache-2.0"),
    `Review ${name} license selection`);
    const upstream = await text(`${folder}/${licenseFiles[name] ?? "LICENSE"}`);
    assert.ok(section(`${name} ${version}`).includes(upstream.trim()), `Incomplete ${name} license`);
  }
});

test("notices cover the npm packages actually contributing bytes to browser bundles", async () => {
  const folders = new Set();
  // Match the production entry points/target; write:false leaves the installed build untouched.
  for (const name of ["background", "content", "vault"]) {
    const { metafile } = await build({
      absWorkingDir: root, entryPoints: [`src/${name}.ts`],
      outfile: `dist/${name}.js`, bundle: true,
      format: name === "content" ? "iife" : "esm", target: "chrome127",
      metafile: true, write: false,
    });
    for (const output of Object.values(metafile.outputs)) {
      for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
        if (bytesInOutput === 0) continue;
        const folder = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1];
        if (folder) folders.add(folder);
      }
    }
  }
  const bundled = await Promise.all([...folders].map(async folder => {
    const pkg = JSON.parse(await text(`${folder}/package.json`));
    return `${pkg.name}@${pkg.version}`;
  }));
  assert.deepEqual([...new Set(bundled)].sort(), packages.map(pkg => `${pkg.name}@${pkg.version}`).sort(),
    "Review bundle dependencies and update third-party notices");
});

test("embedded helper attributions are retained separately from package licenses", async () => {
  const turndown = await text("node_modules/turndown/lib/turndown.browser.es.js");
  const comment = turndown.match(/\/\*[\s\S]*?\*\//g)
    ?.find(value => value.includes("Copyright (c) 2014 Luc Thevenard"));
  assert.ok(comment, "Review Turndown's embedded collapse-whitespace notice");
  const terms = comment.slice(0, -2).replace(/^[ \t]*\* ?/gm, "").split("The MIT License (MIT)")[1];
  assert.ok(terms, "Missing embedded MIT terms");
  const normalized = value => value.replace(/\s+/g, " ").trim();
  assert.ok(normalized(section("collapse-whitespace embedded in Turndown"))
    .includes(normalized(`The MIT License (MIT)${terms}`)));
  const babel = section("Babel helpers embedded in DOMPurify");
  assert.ok(babel.includes("Copyright (c) 2014-present Sebastian McKenzie and other contributors"));
  assert.ok(babel.includes("Copyright (c) 2014-present, Facebook, Inc."));
  assert.ok(babel.includes("Permission is hereby granted"));
  assert.ok(babel.includes("WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE."));
});
