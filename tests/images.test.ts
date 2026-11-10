import test from "node:test";
import assert from "node:assert/strict";
import { syntheticImage, pngChunk, exactEightMiBImage } from "./helpers/images";
import { validateImage, verifyImages, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, MAX_IMAGE_TOTAL_BYTES, MAX_IMAGE_TOTAL_PIXELS, imageDimensions } from "../src/image";
import { validateConversation, validateVault, MAX_VAULT_BYTES, MAX_SNAPSHOT_BYTES } from "../src/schema";
import type { Conversation } from "../src/schema";
import { createVault, addConversation, openConversation, renameConversation, verifyBackup } from "../src/crypto";
import { sealViewState, openViewState } from "../src/handoff";
import type { ViewState } from "../src/handoff";
const password = "otter fern moonstone paper lantern";
const image = syntheticImage();
const body = (attachments = [image, image]): Conversation => ({ version: 3, sourceUrl: "https://gemini.google.com/app", messages: [
  { role: "user", format: "plain", content: "Compare these synthetic shapes.", attachments },
  { role: "assistant", format: "markdown", content: "**Two** shapes.", attachments: [] },
  { role: "user", format: "plain", content: "", attachments: [image] },
] });

test("V3 retains mixed and image-only turns, duplicates and explicit authors without changing V1/V2", async () => {
  assert.deepEqual(validateConversation(body()), body());
  await verifyImages(body());
  for (const version of [1, 2] as const) {
    const old = { version, sourceUrl: body().sourceUrl, messages: [{ role: "user", content: "literal", ...(version === 2 ? { format: "plain" } : {}) }] };
    assert.deepEqual(validateConversation(old), old);
    assert.throws(() => validateConversation({ ...old, messages: [{ ...old.messages[0], attachments: [image] }] }));
  }
  assert.throws(() => validateConversation({ ...body(), messages: [{ role: "user", format: "plain", content: "", attachments: [] }] }));
  assert.throws(() => validateConversation({ ...body(), messages: [{ role: "user", format: "plain", content: "text" }] }));
});

test("128 images are accepted across turns and survive encrypted save, backup and view transfer; 129 fail", async () => {
  for (const count of [32, 33, 64, 65, 128]) {
    const snapshot = body(Array(count - 1).fill(image));
    assert.deepEqual(validateConversation(snapshot), snapshot);
    assert.equal(snapshot.messages.flatMap(message => message.attachments ?? []).length, count);
  }
  const snapshot = body(Array(127).fill(image));
  const singleTurn = { ...snapshot, messages: [{ ...snapshot.messages[0]!, attachments: Array(128).fill(image) }] };
  assert.deepEqual(validateConversation(singleTurn), singleTurn);
  assert.throws(() => validateConversation(body(Array(128).fill(image))), /128-image/);
  assert.throws(() => validateConversation({ ...singleTurn, messages: [{ ...singleTurn.messages[0]!, attachments: Array(129).fill(image) }] }), /128-image/);
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Image count boundary", snapshot);
  const restored = validateVault(JSON.parse(JSON.stringify(saved)));
  const restoredKey = await verifyBackup(restored, password);
  assert.deepEqual(await openConversation(restored, restoredKey, restored.records[0]!), snapshot);
  const state: ViewState = { pending: { ...snapshot, provider: "gemini", mode: "temporary", suggestedTitle: "Shapes" },
    title: "Draft", manualConfirmed: false, coverage: "loaded", selectedId: null, search: "", renameTitle: null };
  const envelope = await sealViewState(key, vault.kdf.salt, crypto.randomUUID(), state);
  assert.deepEqual(await openViewState(key, vault.kdf.salt, envelope), state);
});

test("PNG boundary rejects executable types, URLs, metadata, animation, checksum damage and forged dimensions", () => {
  assert.deepEqual(validateImage(image), image);
  for (const bad of [
    { ...image, mime: "image/svg+xml" }, { ...image, data: "https://example.test/image.png" },
    { ...image, sourceUrl: "https://example.test/private" }, { ...image, width: 17 },
    { ...image, data: image.data + "=" }, { ...image, data: image.data.slice(0, -8) },
    { ...image, data: image.data.slice(0, 50) + (image.data[50] === "A" ? "B" : "A") + image.data.slice(51) },
    syntheticImage(16, 12, { extra: pngChunk("tEXt", Buffer.from("arbitrary metadata")) }),
    syntheticImage(16, 12, { extra: pngChunk("acTL", Buffer.alloc(8)) }),
  ]) assert.throws(() => validateImage(bad));
  for (const [width, height] of [[0, 1], [8193, 1], [8192, 8192], [1.5, 1]]) assert.throws(() => imageDimensions(width!, height!));
  assert.throws(() => validateImage({ ...image, data: "A".repeat(Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 4) }), /8 MiB/);
});

test("well-checksummed but malformed compressed pixel streams fail instead of becoming broken archived images", async () => {
  for (const raw of [Buffer.alloc(0), Buffer.alloc(3), Buffer.alloc(6), Buffer.from([5, 0, 0, 0, 0])]) {
    const invalid = syntheticImage(1, 1, { raw });
    assert.deepEqual(validateImage(invalid), invalid); // Structurally valid, semantically invalid IDAT.
    await assert.rejects(verifyImages({ messages: [{ attachments: [invalid] }] }), /image data/);
  }
  const { vault, key } = await createVault(password);
  await assert.rejects(addConversation(vault, key, "Invalid image", body([syntheticImage(1, 1, { raw: Buffer.alloc(6) })])), /image data/);
  assert.equal(vault.records.length, 0);
});

test("count, aggregate pixels, image bytes and text have independent explicit limits", () => {
  assert.throws(() => validateConversation(body(Array(128).fill(image))), /128-image/); // One more image is in the final turn.
  const large = syntheticImage(4096, 4096);
  assert.deepEqual(validateConversation(body([large, large, large])), body([large, large, large]));
  assert.throws(() => validateConversation(body(Array(8).fill(large))), /128-megapixel/);
  const noisy = syntheticImage(512, 2800, { noise: true });
  assert.throws(() => validateConversation(body(Array(12).fill(noisy))), /64 MiB/);
  const text = body(); text.messages[0]!.content = "x".repeat(1024 * 1024);
  assert.throws(() => validateConversation(text), /1 MiB/);
  assert.equal(MAX_VAULT_BYTES, 128 * 1024 * 1024);
});

test("128-megapixel boundary accepts exact valid pixels while independent limits remain enforced", async () => {
  const large = syntheticImage(4096, 4096);
  const exact = body(Array(8).fill(large)); exact.messages = exact.messages.slice(0, 1);
  assert.deepEqual(validateConversation(exact), exact);
  await verifyImages(exact);
  const over = structuredClone(exact); over.messages[0]!.attachments!.push(syntheticImage(1, 1));
  assert.throws(() => validateConversation(over), /128-megapixel/);
  assert.equal(MAX_IMAGE_TOTAL_PIXELS, 128 * 1024 * 1024);
  assert.equal(MAX_IMAGE_PIXELS, 16 * 1024 * 1024);
  assert.equal(MAX_IMAGE_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_IMAGE_TOTAL_BYTES, 64 * 1024 * 1024);
  assert.equal(MAX_VAULT_BYTES, 128 * 1024 * 1024);
  const aboveOldLimit = body([large, large, large]);
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Pixel budget", aboveOldLimit);
  assert.deepEqual(await openConversation(saved, key, saved.records[0]!), aboveOldLimit);
});

test("exact 64 MiB image payloads fit the coordinated snapshot budget and encrypt within the unchanged vault cap", async () => {
  const image = exactEightMiBImage();
  const exact = body(Array(8).fill(image)); exact.messages = exact.messages.slice(0, 1);
  exact.messages[0]!.content = "x".repeat(1024 * 1024 - 500);
  assert.equal(Buffer.from(image.data, "base64").length * 8, 64 * 1024 * 1024);
  assert.equal(MAX_SNAPSHOT_BYTES, 88 * 1024 * 1024);
  assert.equal(validateConversation(exact).messages[0]!.attachments!.length, 8);
  const over = structuredClone(exact); over.messages[0]!.attachments!.push(syntheticImage(1, 1));
  assert.throws(() => validateConversation(over), /64 MiB total image-data/);
  const { vault, key } = await createVault(password);
  const saved = await addConversation(vault, key, "Exact byte budget", exact);
  const size = Buffer.byteLength(JSON.stringify(saved));
  assert.ok(size > 114 * 1024 * 1024 && size < MAX_VAULT_BYTES);
  const opened = await openConversation(saved, key, saved.records[0]!);
  assert.equal(opened.messages[0]!.attachments!.length, 8);
  assert.equal(opened.messages[0]!.attachments![7]!.data, image.data);
  assert.equal(opened.messages[0]!.content, exact.messages[0]!.content);
});

test("encrypted images survive rename and mixed-version backup verification without rewriting old records", async () => {
  const { vault, key } = await createVault(password);
  const legacy: Conversation = { version: 1, sourceUrl: "https://chatgpt.com/c/synthetic", messages: [{ role: "user", content: "**literal**" }] };
  const first = await addConversation(vault, key, "Legacy", legacy);
  const second = await addConversation(first, key, "Image collection", body());
  assert.deepEqual(second.records[1], first.records[0]);
  assert.deepEqual(second.check, vault.check); assert.deepEqual(second.kdf, vault.kdf);
  assert.ok(!JSON.stringify(second).includes(image.data));
  const renamed = await renameConversation(second, key, second.records[0]!.meta.id, "Renamed images");
  assert.deepEqual(renamed.records[1], first.records[0]);
  const restored = validateVault(JSON.parse(JSON.stringify(renamed))), restoredKey = await verifyBackup(restored, password);
  assert.deepEqual(await openConversation(restored, restoredKey, restored.records[0]!), body());
  assert.deepEqual(await openConversation(restored, restoredKey, restored.records[1]!), legacy);
  const tampered = structuredClone(restored.records[0]!); tampered.meta.title = "Forged";
  await assert.rejects(openConversation(restored, restoredKey, tampered));
  assert.equal(key.extractable, false);
});

test("image snapshots above the former text limit transfer encrypted and vaults can exceed the former 8 MiB cap", async () => {
  const { vault, key } = await createVault(password);
  const large = body([syntheticImage(768, 512, { noise: true })]);
  assert.ok(JSON.stringify(large).length > 1024 * 1024);
  const state: ViewState = { pending: { ...large, provider: "gemini", mode: "temporary", suggestedTitle: "Shapes" },
    title: "Draft", manualConfirmed: false, coverage: "loaded", selectedId: null, search: "", renameTitle: null };
  const envelope = await sealViewState(key, vault.kdf.salt, crypto.randomUUID(), state);
  assert.ok(!JSON.stringify(envelope).includes(large.messages[0]!.attachments![0]!.data));
  assert.deepEqual(await openViewState(key, vault.kdf.salt, envelope), state);
  let current = vault;
  for (let index = 0; index < 4; index++) current = await addConversation(current, key, `Images ${index}`, large);
  assert.ok(JSON.stringify(current).length > 8 * 1024 * 1024);
  assert.equal(validateVault(current).records.length, 4);
  assert.deepEqual(await openConversation(current, key, current.records[0]!), large);
});
