import { createVault } from "../../src/crypto";
import { bytesToBase64, validateVault } from "../../src/schema";
import type { Conversation, RecordEntry } from "../../src/schema";
import { providerForUrl } from "../../src/sites";

// Reproduce the original V1 wire format independently of the current save path.
// Only synthetic conversations belong in this helper's callers.
export async function createLegacyVault(passphrase: string, entries: { title: string; body: Conversation }[]) {
  const { vault, key } = await createVault(passphrase);
  const encoder = new TextEncoder(), records: RecordEntry[] = [];
  for (const { title, body } of entries) {
    const meta = { id: crypto.randomUUID(), title, provider: providerForUrl(body.sourceUrl)!,
      savedAt: "2026-01-01T00:00:00.000Z", messageCount: body.messages.length };
    const aad = JSON.stringify(["quiet-vault", 1, "conversation", vault.kdf.salt,
      meta.id, title, meta.provider, meta.savedAt, meta.messageCount]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv,
      additionalData: encoder.encode(aad), tagLength: 128 }, key, encoder.encode(JSON.stringify(body)));
    records.push({ meta, sealed: { iv: bytesToBase64(iv), ciphertext: bytesToBase64(new Uint8Array(ciphertext)) } });
  }
  // Tests deliberately corrupt these wire fixtures. Production validation now
  // returns immutable snapshots; clone to model mutable/untrusted stored input.
  return { key, vault: structuredClone(validateVault({ ...vault, version: 1, records })) };
}
