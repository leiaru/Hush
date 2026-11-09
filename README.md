# Hush

*From temporary to permanent. Yours to keep.*

Hush is a Chrome/Chromium Manifest V3 extension for explicitly saving ChatGPT, Claude and Gemini conversations to a local encrypted archive. Message contents and source URLs are encrypted; titles, providers, dates and message counts remain readable and searchable.

No account, backend, analytics, uploads, passive recording or remote scripts. All rendering dependencies are bundled locally.

## Install

Requires Node.js 22+ to build and Chrome/Chromium 127+ to run. This is an unpacked extension, not a Chrome Web Store release.

```sh
npm ci --ignore-scripts
npm run build
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked**, then select this project's `dist/` directory.
3. Optionally pin Hush to the browser toolbar.

Hush connects to already-open supported chats without refreshing them. If connection fails, check the extension's **Details → Site access**, allow the supported site, and choose **Retry connection** in Hush. Arc uses the same Chromium extension manager; automated browser tests use Chromium and do not guarantee identical behavior in every browser fork or OS authentication UI.

**Updating:** rebuild in the same location and reload **Hush only** in the extension manager. Do not refresh an unsaved temporary chat to reconnect. Keep the installed path and extension identity: removing/reinstalling the extension, changing profiles or loading it from another path can lose access to its local vault and passkey enrollment. Export an encrypted backup before changing installations.

## Save and read conversations

1. Open a chat on `https://chatgpt.com`, `https://chat.openai.com`, `https://claude.ai` or `https://gemini.google.com`.
2. Open Hush using the toolbar icon, or the dismissible page lock shown when temporary/incognito mode is detected.
3. Create a vault with a long, unique passphrase, or unlock an existing vault.
4. Choose **Save current chat**. For ChatGPT, leave the source chat untouched while Hush scrolls through and verifies the rendered history. **Cancel capture** stops the operation.
5. Review the preview, especially the first/last messages and authors. Edit the title and choose **Encrypt & save**. When temporary mode is unknown or regular, explicit manual-save confirmation is also required.

Opening Hush or capturing a preview does not save anything. Each confirmed save creates an independent snapshot. Cancel, Lock, closing, or a failed recapture clears the unsaved preview. A capture interrupted by navigation, source interaction or a lost connection fails without saving a partial result.

The archive supports title/provider search, authenticated renaming and confirmed deletion. Deleting a snapshot does not delete exported backups. User text remains literal unless its source DOM actually formats it. Assistant Markdown supports headings, lists, quotations, ordinary tables, safe links and locally highlighted code. **Copy code** deliberately exposes that text to the system clipboard; links open externally only when clicked.

### Popup and archive tab

The page lock opens the browser's toolbar-attached popup. If the browser rejects that request, Hush can open an archive tab instead. It does not create a separate popup-type browser window.

**Open the full vault** and **Return to toolbar popup** transfer an encrypted, in-memory draft through a one-time acknowledged handoff. The destination authenticates independently before restoring it. Keys and passphrases are not transferred; the draft is not written to storage. If opening or transfer fails, the source view and its unsaved draft remain intact. Returning to the toolbar requires the source chat to remain open.

## Capture coverage and limitations

- **ChatGPT:** collects overlapping rendered windows from the starting position back to the top, then independently verifies from top to bottom. Identity and order come from supported message boundaries, not author alternation or matching text. Repeated messages remain separate. The original scroll position is restored when the source remains valid.
- **Claude and Gemini:** capture currently loaded messages only. Load any earlier messages you need before capturing and check the preview.
- Unsupported speakers/layouts, missing identity overlap, changed content or formatting, and unverified messages fail closed. A temporarily incomplete ChatGPT layout has a bounded recovery window; unknown text must remain connected and unchanged and become recognized content. Disappearing, hidden or changed unknown content cannot silently become a successful partial capture.
- Streaming responses must finish first. History the site cannot render, hidden branches, deleted messages, image/attachment contents and interactive artifacts are not recovered. Merged table cells and mathematical typesetting are not fully reproduced.
- ChatGPT traversal is limited to three minutes. Snapshots are limited to 2,000 messages and 1 MiB; the vault is limited to 1,000 snapshots and 8 MiB. Exceeding limits produces an error rather than truncation.

Temporary-mode detection is conservative. ChatGPT's single `temporary-chat=true` query flag is sufficient on its supported origins. Otherwise Hush checks compatible visible mode controls/headings. Claude and Gemini have separate adapters; one provider's URL flag is not reused for another. Missing/conflicting evidence is **unknown**, not regular. English control labels are supported; unsupported localized layouts can require manual saving. Provider markup changes may require adapter updates.

### Structure-only capture diagnostic

An unsupported ChatGPT live turn may produce a **Last ChatGPT layout failure** card with **Review structure-only report**, **Copy diagnostic** and **Clear**. It contains bounded element/marker categories, visibility/connectivity flags, counts, relative timing and the check that stopped capture—not conversation text, HTML, URLs, titles or message/credential IDs.

The latest report stays only in the current unlocked view, including through a retry. Lock, expiry, closing or Clear removes it. Copy it before closing the popup if you want to share it in a bug report. Copying uses the system clipboard, which may have OS history/synchronization. Hush does not upload or persist the report. Clipboard denial leaves it available for manual copying; failed diagnostic sampling may leave no report. Diagnostics never relax capture checks or implicitly save a conversation.

## Sessions and optional Touch ID

**Settings → Session length** offers 5 minutes, 30 minutes (recommended default), or 1 hour, fixed from successful unlocking. Activity never renews a session. Changes apply to the next unlock, not an existing deadline. Each view authenticates independently; there is no shared unlock, inactivity lease or grace period. Expiry is checked before protected actions and accepting asynchronous results, not just by a timer.

Optional **Touch ID** uses browser passkeys with the WebAuthn PRF extension. It requires a provider that returns an actual encryption secret; ordinary passkey sign-in is insufficient. On supported macOS configurations, Apple Passwords / iCloud Keychain can provide this route. Hush does not install a companion or change browser/provider permissions.

To enable it:

1. Unlock Hush with the vault passphrase, in either the toolbar popup or archive tab.
2. Open **Settings → Touch ID**, turn on the switch and confirm the passphrase again.
3. Create the labelled **Hush vault …** passkey with a compatible provider.
4. Complete a fresh verification. Hush enables the switch only after the PRF secret successfully unwraps and verifies the current vault key. Providers returning PRF only on assertions require an additional verification.

Once enrolled, opening a foreground Hush view requests one fresh assertion automatically, without a separate tab or extra Hush Unlock click. The browser may still show its own chooser or verification UI. Cancellation leaves passphrase recovery and explicit retry available. Lock, expiry, focus changes and enrollment changes never cause automatic retry loops. Setup does not renew the current session.

**WebAuthn cannot enforce fingerprint-only verification**, prohibit OS/provider password fallback, identify the actual verification method, or guarantee invalidation when fingerprints change. Passkeys may sync through their provider; that is separate from Hush's local conversation storage. Keep the original passphrase: a synced passkey alone cannot restore an exported backup or a lost extension profile.

Turning off Touch ID removes Hush's local wrapped-key enrollment and revokes passkey-authenticated views. Independently passphrase-unlocked views remain separate. Provider credentials must be deleted manually using the exact label shown by Hush. Cancelled/failed setup can also leave an unused provider credential. Revocation cannot erase previously copied encrypted enrollment files.

The optional native implementation under [`native/`](native/README.md) is not used or bundled by the current extension.

## Backups and security

Exported backups contain encrypted bodies and readable metadata. Restore requires the original passphrase and verifies every record before replacing the current vault; it does not merge vaults. Export the existing vault before restoring another. Removing the extension/profile deletes its local data.

Hush uses browser Web Crypto: AES-256-GCM with fresh random nonces and PBKDF2-SHA-256 with 600,000 iterations and a random vault salt. Session keys are non-exportable and held only in the unlocked view. Passkey setup adds a separate authenticated wrapped-key envelope; it does not replace the passphrase or change backup encryption.

At-rest encryption does not protect an unlocked or compromised endpoint, prevent offline guessing of a weak passphrase, hide readable titles/metadata, or detect all archive deletion/reordering/rollback. There is no passphrase reset. No independent security audit has been performed. See [SECURITY.md](SECURITY.md) for the threat model, storage boundaries and reporting guidance.

## Develop and test

```sh
npm ci --ignore-scripts
npx playwright install chromium
npm run check
```

`check` validates the publication file set, typechecks, runs unit/security tests, builds the extension, and runs browser tests. Tests use synthetic conversations/vaults and disposable Chromium profiles. Authentication uses doubles or a CDP virtual authenticator, not real credentials or OS biometric requests. Clipboard tests are mocked. Browser tests can create screenshots and failure traces under ignored `test-results/`.

Main modules:

- `src/adapters.ts`, `src/gemini.ts`, `src/sites.ts`: provider layout/mode adapters and exact HTTPS gating.
- `src/collect.ts`, `src/capture-order.ts`: bounded traversal, continuity and independent verification.
- `src/capture-client.ts`, `src/capture-bridge.ts`: cancellable private capture ports.
- `src/capture-diagnostic.ts`: closed-schema structural diagnostic sampling/validation.
- `src/crypto.ts`, `src/schema.ts`, `src/store.ts`: encryption, data validation and revision-checked storage.
- `src/passkey.ts`, `src/session.ts`, `src/settings.ts`, `src/preference-store.ts`: authentication, fixed sessions and wrapped enrollment.
- `src/view.ts`, `src/handoff.ts`, `src/launch.ts`: encrypted view handoffs and toolbar opening.
- `src/formatting.ts`, `src/render.ts`, `src/links.ts`: safe semantic extraction and local rendering.
- `src/background.ts`, `src/content.ts`, `src/vault.ts`, `public/`: extension integration and UI.

### Source publication

`publication-files.json` is the explicit source-file allowlist. Run `npm run check:publication` after adding or removing files; new first-party files require review before inclusion. The check rejects missing/unlisted files and symlinks in the publication set and checks for common private-path/transcript markers. Before a commit, run `npm run check:publication -- --staged` to require the complete Git index to match the reviewed working files, scanning staged bytes too. It is an accidental-disclosure safeguard, not a proof that arbitrary prose or encoded content is safe.

Dependencies, build outputs, screenshots, traces, signing material, backups and local tooling state are not source-publication inputs. Do not distribute a ZIP of the entire working directory. Inspect the exact staged tree and any separately built release artifact, including third-party license notices, before publication. Keep private work notes and support records outside the repository.
