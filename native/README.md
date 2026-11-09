# Optional native companion source

**Not used or bundled by the current Hush extension.** Current authentication uses browser passkeys/PRF; see the [main README](../README.md#sessions-and-optional-touch-id). Building or installing this companion does not enable a native unlock option in the current extension.

This directory contains a macOS native-messaging implementation and isolated protocol/packaging tests. There is no daemon, shared unlock session, network service, vault scraping or passphrase storage. Raw/ad-hoc builds deliberately refuse protected-secret access. A production deployment would require a valid signed/provisioned app, explicit browser registration and separate integration testing.

## Design

Read [PROTOCOL.md](PROTOCOL.md) for framing and request validation.

The companion stores a random 32-byte wrapping secret in the data-protection Keychain, not a vault key or passphrase. Items are nonsynchronizing and protected by `WhenUnlockedThisDeviceOnly` and `biometryCurrentSet`. A fresh biometric context with zero reuse duration is used for each protected read. The protected Keychain read—not a Boolean authentication result—authorizes release. Enrollment is scoped by the exact extension origin, vault identity and enrollment UUID; existing items are not overwritten.

The app checks its Apple-anchored Developer ID signature, signing metadata, provisioning-profile presence and signed origin allowlist. macOS enforces restricted entitlements and Keychain access controls. Packaging additionally checks profile expiry, app/team authorization, signatures and Gatekeeper assessment. There is no unsigned or file-based-secret fallback.

Origin allowlisting protects the browser-facing interface, not against an already compromised local endpoint that can imitate process arguments. Protected reads still require the Keychain ACL. Mutable buffers are cleared where practical, but platform/string copies cannot be guaranteed erased. Termination during enrollment can leave an unused protected item; there is no blanket Keychain cleanup operation.

## Build and test

Requires macOS with compatible Swift command-line tools and Apple frameworks.

```sh
cd native
swift run HushNativeCoreTests
swift build -c release --product HushCompanion
python3 -m unittest discover -s Tests -v
```

The Swift tests use an executable assertion harness, so XCTest is not required. Tests use fake storage and disposable directories. They do not add, read or delete real Keychain items, evaluate real biometrics, sign/install an app or alter browser registration. Protocol/policy simulations do not establish a working signed deployment.

Build products under `.build/` and `build/`, Python caches, dSYMs, signing profiles and credentials are not publication inputs. Debug information and bytecode can embed local build paths.

## Packaging reference

Packaging is intended for maintainers implementing a separately reviewed native integration, not for current Hush users. It requires an Apple Developer team, a **Developer ID Application** identity with its private key available locally, and an unexpired provisioning profile authorizing the registered app identity and Keychain group. Do not store signing credentials/profiles in the repository or weaken Gatekeeper/SIP to bypass missing prerequisites.

From the project root, replace the placeholders:

```sh
python3 native/package.py build \
  --identity 'Developer ID Application: YOUR NAME (TEAMID)' \
  --profile /absolute/path/Hush.provisionprofile \
  --team-id YOURTEAMID \
  --bundle-id YOUR.REGISTERED.BUNDLE.ID \
  --extension-id YOUR_32_LETTER_EXTENSION_ID \
  --output "$PWD/native/build/Hush Companion.app"
```

Repeat `--extension-id` only for additional explicitly authorized installations. Unpacked extension IDs can differ by browser and path. The output must not already exist. The build targets the current Mac architecture; it is not automatically a universal binary. The native host name is `com.hush.companion`.

Notarization/stapling requires the publisher's own Apple tooling and account. Packaging never submits automatically. Notarization uploads the app package, not a Hush vault.

After independent integration testing and Gatekeeper acceptance, explicit registration is available:

```sh
python3 native/package.py install \
  --app "$PWD/native/build/Hush Companion.app" \
  --team-id YOURTEAMID --browser arc
```

`--browser chrome` targets Chrome. Installation copies into `~/Applications/Hush Companion.app` and writes an exact-origin user-level native-messaging registration. It refuses to overwrite an existing app/registration and does not restart the browser or enroll a Keychain item.

To remove only a matching registration:

```sh
python3 native/package.py unregister \
  --app "$HOME/Applications/Hush Companion.app" --browser arc
```

Unregistering does not delete the app, protected Keychain items, vaults, backups or profiles. Any integration that enrolled secrets needs an explicit, scoped revocation/cleanup procedure before removing its native host. Never delete unrelated Keychain entries or an entire Keychain.

## References

- [Apple TN3137: On Mac keychains](https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains)
- [Restricting Keychain accessibility](https://developer.apple.com/documentation/security/restricting-keychain-item-accessibility)
- [Keychain access groups](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps)
- [App-like bundling for restricted entitlements](https://developer.apple.com/documentation/xcode/signing-a-daemon-with-a-restricted-entitlement)
- [Chrome native messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
