import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { checkPublication } from "../scripts/check-publication.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "hush-publication-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = ["README.md", "publication-files.json"];
  const put = (path, value) => writeFile(join(root, path), value);
  const manifest = entries => put("publication-files.json", JSON.stringify(entries));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  await put("README.md", "Synthetic project documentation.\n");
  await manifest(files);
  return { root, files, put, manifest, git };
}

test("publication accepts exactly the reviewed text files and skips generated outputs", async t => {
  const f = await fixture(t);
  await mkdir(join(f.root, "dist"));
  await f.put("dist/output.bin", Buffer.from([0, 255]));
  assert.deepEqual((await checkPublication(f.root)).problems, []);
});

test("publication rejects missing files and unlisted local records even if ignored", async t => {
  const f = await fixture(t);
  await rm(join(f.root, "README.md"));
  await f.put(".gitignore", "local/\n");
  await mkdir(join(f.root, "local"));
  await f.put("local/note.txt", "Synthetic private note");
  const { problems } = await checkPublication(f.root);
  assert.ok(problems.includes("README.md: missing regular file"));
  assert.ok(problems.includes(".gitignore: unlisted file"));
  assert.ok(problems.includes("local: unlisted directory"));
});

test("publication rejects file and directory symlinks without reading their targets", async t => {
  const f = await fixture(t);
  await rm(join(f.root, "README.md"));
  await symlink("publication-files.json", join(f.root, "README.md"));
  await symlink(".", join(f.root, "source"));
  await f.manifest([...f.files, "source/README.md"]);
  const { problems } = await checkPublication(f.root);
  assert.ok(problems.includes("README.md: symlink"));
  assert.ok(problems.includes("source: symlink"));
  assert.ok(problems.includes("source/README.md: missing regular file"));
});

test("publication rejects malformed allowlists, traversal and generated publication entries", async t => {
  const f = await fixture(t);
  for (const entries of [null, [], ["README.md"], [...f.files, "README.md"],
    [...f.files, "../outside"], [...f.files, "/absolute"], [...f.files, "dist/output.js"],
    [...f.files, "src/./code.ts"], [...f.files, "src\\code.ts"]]) {
    await f.manifest(entries);
    await assert.rejects(checkPublication(f.root), /Invalid publication allowlist/);
  }
});

test("publication rejects binary and invalid UTF-8 in reviewed files", async t => {
  const f = await fixture(t);
  await f.put("README.md", Buffer.from([255, 254]));
  assert.ok((await checkPublication(f.root)).problems.includes("README.md: not UTF-8 text"));
  await f.put("README.md", "synthetic\0binary");
  assert.ok((await checkPublication(f.root)).problems.includes("README.md: binary content"));
});

test("publication detects generic private markers without echoing matched contents", async t => {
  const f = await fixture(t);
  const samples = [
    ["absolute home path", ["", "Users", "synthetic-person", "notes"].join("/")],
    ["Windows home path", ["C:", "Users", "synthetic-person", "notes"].join("\\")],
    ["transcript command", ["af", "head", "synthetic-session"].join(" ")],
    ["private narrative", ["this", "support", "conversation"].join(" ")],
    ["prompt delimiter", "<|" + "im_start" + "|>"],
    ["privileged prompt record", JSON.stringify({ role: "system", content: "synthetic" })],
    ["credential-like material", "ghp_" + "x".repeat(36)],
  ];
  for (const [label, sample] of samples) {
    await f.put("README.md", sample);
    const { problems } = await checkPublication(f.root);
    assert.deepEqual(problems, [`README.md: ${label}`]);
    assert.ok(!problems.join("\n").includes(sample));
  }
});

test("publication permits synthetic chat content and authentication prompt documentation", async t => {
  const f = await fixture(t);
  await f.put("README.md", 'Synthetic prompt: explain a table. Save this conversation. A WebAuthn prompt requests verification. {"role":"user","text":"Example"}');
  assert.deepEqual((await checkPublication(f.root)).problems, []);
});

test("publication staged mode requires the complete reviewed index and matching bytes", async t => {
  const f = await fixture(t);
  await assert.rejects(checkPublication(f.root, { staged: true }));
  f.git("init", "--quiet");
  assert.equal((await checkPublication(f.root, { staged: true })).problems.length, 2);
  f.git("add", "--", ...f.files);
  assert.deepEqual((await checkPublication(f.root, { staged: true })).problems, []);
  await f.put("README.md", "Different reviewed text.\n");
  assert.ok((await checkPublication(f.root, { staged: true })).problems.includes("README.md: index differs from reviewed working file"));
});

test("publication scans staged content even when the working file is clean", async t => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await f.put("README.md", ["", "home", "synthetic-person", "notes"].join("/"));
  f.git("add", "--", ...f.files);
  await f.put("README.md", "Clean working file");
  const { problems } = await checkPublication(f.root, { staged: true });
  assert.ok(problems.includes("index:README.md: absolute home path"));
  assert.ok(problems.includes("README.md: index differs from reviewed working file"));
});

test("publication staged mode rejects forced generated files and symlink entries", async t => {
  const f = await fixture(t);
  f.git("init", "--quiet");
  await mkdir(join(f.root, "dist"));
  await f.put("dist/output.txt", "Synthetic build output");
  await rm(join(f.root, "README.md"));
  await symlink("publication-files.json", join(f.root, "README.md"));
  f.git("add", "-f", "--", ...f.files, "dist/output.txt");
  const { problems } = await checkPublication(f.root, { staged: true });
  assert.ok(problems.includes("dist/output.txt: unlisted staged file"));
  assert.ok(problems.includes("README.md: non-regular or unmerged staged file"));
});
