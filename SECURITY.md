# Security model

Hush is a local encrypted conversation archive. It has no backend, analytics, upload endpoint or automatic recording. This document describes intended boundaries and limitations, not a security certification. No independent security audit has been performed.

## Encryption and storage

- Message bodies and source URLs use AES-256-GCM with 128-bit authentication tags and fresh random 96-bit nonces. Vault keys are derived from the passphrase with PBKDF2-SHA-256, 600,000 iterations and a random 32-byte salt.
- Titles, provider names, save dates, record IDs and message counts remain readable. Individual record metadata is authenticated as additional data when that record is decrypted. The locked index does not authenticate every record on display.
- The archive does not have an authenticated collection manifest or external rollback counter. Individual-record authentication does not prevent removal, reordering or replay of previously valid records, or replacement with an older valid vault. Revision checks prevent accidental concurrent overwrites, not malicious rollback.
- Ordinary session keys are non-exportable Web Crypto keys held only in the unlocked view. Explicit passkey enrollment temporarily rederives an exportable key after confirming the passphrase, solely to wrap it locally. Byte buffers are cleared where practical, but JavaScript strings and browser memory cannot be guaranteed erased. Non-exportable is not a Secure Enclave or hardware-memory guarantee.
- `chrome.storage.local` holds encrypted envelopes, readable metadata, non-secret preferences and optional wrapped-key enrollment. Hush does not use Chrome Sync, session storage, localStorage or IndexedDB for vault data. Storage is restricted to trusted extension contexts; content scripts do not receive keys or passphrases.
- Large local transfers use ordered, size-bounded chunks with backpressure, cancellation and fixed deadlines. Vault ports are restricted to trusted top-level Hush views; storage writes still validate the complete envelope and compare the expected revision before committing. Incomplete transfers do not write partial vaults. The capture bridge validates and forwards chunks without assembling the plaintext snapshot. View handoffs remain encrypted and bound to the token and recipient document; the source retains its draft until complete receipt is acknowledged. No worker receives a vault key or provides a shared unlocked session.
- The existing versioned storage, authenticated key-check marker and archive identifiers are compatibility contracts. Version 1 message bodies render literally; version 2 explicitly distinguishes plain text and Markdown; version 3 adds image bytes inside the encrypted body. New records do not rewrite older ciphertext.

Use a long, unique passphrase, preferably several randomly chosen words. Passkey unlock does not strengthen passphrase-encrypted backups against offline guessing. Hush has no password reset or server-held recovery key.

## Passkeys and verification

Browser enrollment requires a real 32-byte WebAuthn PRF output. The output wraps the vault key using AES-GCM and authenticated binding metadata, including vault/enrollment identity, extension origin, credential ID, public key, salt and user handle. Enrollment is enabled only after a fresh assertion unwraps and verifies the current vault key.

Assertions verify the fresh challenge, exact origin, credential/RP identity, user-presence and verification flags, and ES256 signature. The unwrapped key must also decrypt the original vault key check. No attestation/hardware-provenance claim is made. Assertion counters are not used as clone detectors because synced credentials may have zero or non-monotonic counters.

The PRF secret, raw vault key and passphrase are not persisted. Wrapped enrollment is outside exported backups. It is bound to the installation and cannot by itself restore a lost profile or passphrase-encrypted backup.

WebAuthn user verification is not proof of fingerprint use. Hush cannot enforce fingerprint-only authentication, prohibit provider/OS password fallback, prove which password manager was used, or guarantee revocation after fingerprint changes. Provider credential sync is independent of Hush conversation storage.

Disabling enrollment removes the current local unlock route, not the provider credential or copied historical ciphertext. Cancelled setup may leave an unused credential at the provider. Delete only the exact labelled credential when cleaning up.

## Sessions and asynchronous operations

Each view has its own fixed authentication deadline, using wall and monotonic clocks. Activity does not renew it; changing preferences affects the next unlock. Observed backward wall-clock movement fails closed. Wall time counts sleep when execution resumes, but no exact suspended-timer or OS lock/sleep-event guarantee is made.

Lock, expiry, cancellation and view closure abort pending operations and invalidate their results. Expiry/epoch checks apply before protected actions and accepting asynchronous replies. Already-dispatched encrypted storage writes or explicit clipboard writes may complete after locking, but cannot restore an unlocked session or cleared UI.

View handoff carries only authenticated ciphertext through an acknowledged, one-time in-memory exchange. The destination authenticates independently. The background worker is not a shared key owner and does not persist drafts.

## Capture and rendering

Capture occurs only on explicit user action and on the four exact supported HTTPS origins. Provider layout changes, unrecognized roles/content, continuity gaps and changed messages cause failure rather than partial snapshots. ChatGPT traversal verifies rendered history; Claude/Gemini capture loaded content only. Neither approach recovers data the provider cannot render.

Provider HTML is not saved as executable content. Text extraction builds a resource-free semantic representation; rendering uses locally bundled Markdown-it, DOMPurify and Highlight.js. Raw HTML, Markdown image resources, unsafe links, arbitrary classes and event handlers are excluded. Links open externally only when clicked. Copy actions intentionally expose text to the system clipboard.

Supported Gemini user-image cards are captured separately from text. The collector copies already-decoded origin-clean pixels to PNG, checks attachment identity/order and source stability across encoding, and independently verifies the pixels again. It makes no fetch requests and stores no image source URL. The result is a still page-available pixel copy, not a promise of original-file recovery. Unsupported, changing, unreadable, unloaded or over-limit attachments fail rather than disappear. Image-bearing messages are bounded by count, sides, total pixels and encoded bytes; decoded raster scanlines are also checked against their exact expected budget. Only a narrow 8-bit RGB/RGBA, noninterlaced PNG subset is accepted, with validated signatures, chunk lengths/order, checksums and compressed pixel streams; SVG, animation and arbitrary metadata chunks are rejected. Preview and reader image elements receive only these validated inline PNG bytes, and only near the visible viewport (including clipping by nested scroll panes). Offscreen elements release their sources; clear, replacement, lock and expiry disconnect their observers and drop the renderer's image-source references. Deferred loading and image events recheck the owning view's fixed session before accepting results; queued callbacks cannot revive cleared content. Dimensions reserve layout without loading pixels. This is not a hard browser-memory limit: encoded plaintext remains while the view is unlocked and browser caches may retain decoded pixels. The aggregate image budgets are 128 megapixels and 64 MiB of PNG data, with an 88 MiB serialized snapshot limit; per-image limits remain separate, and full capture/import verification still processes all images. The encrypted vault remains capped at 128 MiB, including base64 overhead. Chunked transport is not a hard memory ceiling: complete bodies/envelopes are still assembled and cryptographic/validation buffers can coexist. Raw HTML cannot supply image elements or resource URLs.

Optional capture diagnostics contain fixed-vocabulary structural metadata and relative timing, not source text, URLs, message IDs or secrets. They are memory-only, explicitly copyable, and cleared with the view/session. OS clipboard history or synchronization is outside Hush's control.

## Permissions and external copies

The extension requests `storage`, `scripting` and `unlimitedStorage`, plus host access limited to ChatGPT, its legacy alias, Claude and Gemini. Scripting reconnects the packaged content script to already-open supported tabs without refreshing them. `unlimitedStorage` removes the browser's ordinary local-storage quota; Hush independently caps the serialized encrypted vault at 128 MiB and does not gain additional network or website access. The extension has no external messaging or web-accessible resource declarations. Extension-page CSP blocks network connections and remote/inline scripts.

Local storage is not a promise that files never leave the device. OS backups, browser-profile roaming, cloud-backed download folders and clipboard managers can copy data. The provider retains its own original conversation according to its policies. Saving a temporary conversation deliberately creates an additional local copy.

## Reporting problems

Do not include real conversation text, passphrases, vault keys, passkey output, credential metadata, browser profiles or exported vaults in public reports. Prefer a minimal synthetic reproduction. A structure-only diagnostic can help with a capture-layout failure; review it before sharing.

For a suspected security vulnerability, contact the repository maintainer privately before posting exploit details publicly. Source tests and browser simulations are useful regression evidence, not substitutes for an independent security review or testing every supported browser/OS/provider combination.
