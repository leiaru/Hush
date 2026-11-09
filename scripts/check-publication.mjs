import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const generatedRoots = new Set([
  ".git", "node_modules", "dist", "test-results", "playwright-report", "coverage",
  "native/.build", "native/build",
]);
const decoder = new TextDecoder("utf-8", { fatal: true });
const markers = [
  ["absolute home path", /\/(?:Users|home)\/[^/\s]+/],
  ["Windows home path", /\b[A-Z]:\\Users\\[^\\\s]+/i],
  ["macOS temporary path", /\/var\/folders\//],
  ["transcript command", /\b(?:af|agent-fixes)\s+(?:head|tail|session\s+(?:search|last-exchange|last-response))\b/],
  ["private narrative", /\b(?:(?:this|our) (?:support|development) conversation|our[ ]conversation)\b/i],
  ["prompt delimiter", /<\|(?:im_start|im_end|system|developer|assistant|user)\|>/],
  ["privileged prompt record", /"role"\s*:\s*"(?:system|developer)"/],
  ["credential-like material", /(?:gh[pousr]_[A-Za-z\d]{30,}|github_pat_[A-Za-z\d_]{40,}|sk-(?:proj-)?[A-Za-z\d_-]{32,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/],
];

function generated(path) {
  return [...generatedRoots].some(root => path === root || path.startsWith(`${root}/`))
    || path.split("/").some(part => part === "__pycache__" || part === ".DS_Store")
    || /\.py[cod]$/.test(path);
}

function validPath(path) {
  return typeof path === "string" && /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path)
    && path.split("/").every(part => part !== "." && part !== "..") && !generated(path);
}

// The allowlist is a review boundary, not a proof that arbitrary prose is safe.
// Only file names and categories are reported; never print matching contents.
export async function checkPublication(root, { staged = false } = {}) {
  root = await realpath(root);
  const problems = [];
  const files = JSON.parse(await readFile(join(root, "publication-files.json"), "utf8"));
  if (!Array.isArray(files) || files.length === 0 || files.some(path => !validPath(path))
      || new Set(files).size !== files.length || !files.includes("publication-files.json")) {
    throw new Error("Invalid publication allowlist");
  }
  const allowed = new Set(files);
  const contents = new Map();
  const directories = new Set();
  for (const file of files) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  }

  function inspect(path, bytes) {
    let text;
    try { text = decoder.decode(bytes); }
    catch { problems.push(`${path}: not UTF-8 text`); return; }
    if (text.includes("\0")) problems.push(`${path}: binary content`);
    for (const [label, pattern] of markers) {
      if (pattern.test(text)) problems.push(`${path}: ${label}`);
    }
  }

  async function walk(directory = "") {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (generated(path)) continue;
      if (entry.isSymbolicLink()) { problems.push(`${path}: symlink`); continue; }
      if (entry.isDirectory()) {
        if (!directories.has(path)) { problems.push(`${path}: unlisted directory`); continue; }
        await walk(path);
      } else if (!entry.isFile()) problems.push(`${path}: not a regular file`);
      else if (!allowed.has(path)) problems.push(`${path}: unlisted file`);
      else {
        const bytes = await readFile(join(root, path));
        contents.set(path, bytes);
        inspect(path, bytes);
      }
    }
  }
  await walk();
  for (const path of files) if (!contents.has(path)) problems.push(`${path}: missing regular file`);

  if (staged) {
    // Require a repository at this root, never an accidentally discovered parent.
    await lstat(join(root, ".git"));
    const git = args => execFileSync("git", ["-C", root, ...args], {
      maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    });
    const top = await realpath(git(["rev-parse", "--show-toplevel"]).toString().trim());
    if (top !== root) throw new Error("Git root does not match publication root");
    const indexed = new Set();
    for (const row of git(["ls-files", "--stage", "-z"]).toString().split("\0").filter(Boolean)) {
      const match = /^(\d+) ([a-f\d]+) ([0-3])\t([\s\S]+)$/.exec(row);
      if (!match) throw new Error("Invalid Git index record");
      const [, mode, object, stage, path] = match;
      indexed.add(path);
      if (!allowed.has(path)) { problems.push(`${path}: unlisted staged file`); continue; }
      if (stage !== "0" || !["100644", "100755"].includes(mode)) {
        problems.push(`${path}: non-regular or unmerged staged file`); continue;
      }
      const bytes = git(["cat-file", "blob", object]);
      inspect(`index:${path}`, bytes);
      if (!contents.get(path)?.equals(bytes)) problems.push(`${path}: index differs from reviewed working file`);
    }
    for (const path of files) if (!indexed.has(path)) problems.push(`${path}: not staged`);
  }
  return { files, problems };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (args.some(arg => arg !== "--staged") || args.length > 1) throw new Error("Usage: check-publication.mjs [--staged]");
    const { files, problems } = await checkPublication(fileURLToPath(new URL("..", import.meta.url)), {
      staged: args.includes("--staged"),
    });
    if (problems.length) {
      console.error(problems.join("\n"));
      process.exitCode = 1;
    } else console.log(`Publication file check passed: ${files.length} reviewed source files${args.length ? " and matching index" : " (working tree only)"}.`);
  } catch {
    console.error("Publication check could not complete. Check the allowlist, file permissions and Git index when requested.");
    process.exitCode = 1;
  }
}
