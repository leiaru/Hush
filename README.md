# Hush

Save temporary chats from ChatGPT, Claude and Gemini to a local encrypted vault. No account, backend, analytics or automatic recording—you choose what to keep.

[MIT licensed](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [How I built it](https://leiaruseva.com/builds/hush/)

<img width="946" height="630" alt="image" src="https://github.com/user-attachments/assets/73a75647-62e3-489d-b465-1777d2407773" />


## What it supports

- **Providers:** ChatGPT, Claude and Gemini.
- **Images:** User-uploaded images in Gemini, alongside text or in image-only messages. Saved images are still copies of what the page displays, not original-file backups. Image support does not yet cover ChatGPT, Claude, or Gemini's replies.
- **Reading:** Formatted replies, tables and syntax-highlighted code with a copy button. Search by title or provider, rename conversations, or delete them. Read in the toolbar popup or expand to a full vault tab.

## Install

Requires Node.js 22+ and Chrome/Chromium 127+. Hush is currently an unpacked extension, not a Chrome Web Store release.

```sh
npm ci --ignore-scripts
npm run build
```

Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select `dist/`. Pin Hush to the toolbar for easy access.

**Updating:** rebuild in the same location and reload **Hush only**. Don't refresh an unsaved temporary chat. Export a backup before removing the extension or changing browser profiles.

## Save a conversation

1. Open a temporary chat. Hush's lock button appears at the side of the page.
2. Click it to open Hush, then create a vault with a long, unique passphrase or unlock your existing vault.
3. Choose **Save current chat**, review the preview, adjust the title, and select **Encrypt & save**.

Nothing is saved until you confirm.

## Settings

### Session length

Choose **5 minutes**, **30 minutes** (default), or **1 hour**, then select **Save session length**. The timer starts when you unlock; activity doesn't extend it. Changes apply to your next unlock. Each view unlocks separately, and closing it ends its session. Use the lock icon to lock sooner.

### Touch ID (optional)

Unlock with your passphrase, turn on **Touch ID**, confirm your passphrase, and follow the prompts to create and verify a passkey. This requires compatible browser/passkey support; on supported Macs, choose **Apple Passwords / iCloud Keychain**.

Once enabled, opening Hush starts authentication automatically. Cancel to use your passphrase instead. Your system may offer a password fallback—Hush cannot require fingerprints exclusively. Turning the setting off disables this unlock method; delete the passkey separately in your password manager if desired.

## Backups and privacy

Use **Export backup** to keep an encrypted copy of your vault. **Restore backup replaces the current vault** and requires the backup's original passphrase, even with Touch ID enabled. Keep your passphrase safe: there is no reset or recovery service.

Titles, messages, images and source URLs are encrypted; providers, dates and message counts remain readable. Unlock to browse or search titles. Existing vaults upgrade on the next successful unlock, and older backups can still be restored. Previously exported backups still have readable titles—replace those files with new exports. Hush does not upload your conversations. See [SECURITY.md](SECURITY.md) for the security model and limitations. Hush has not been independently security-audited.

## Development

After installing dependencies:

```sh
npx playwright install chromium
npm run check
```

This runs publication checks, typechecking, unit tests, a build and browser tests using synthetic conversations. Keep `LICENSE` and `THIRD_PARTY_NOTICES.md` with redistributed builds.
