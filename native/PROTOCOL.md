# Hush native companion protocol v1

Protocol contract for the optional macOS companion source. The current extension uses browser passkeys instead and does not connect to this host. Native messaging is local: no network, accounts or browser restart. Automated tests use synthetic data and fake storage.

Host name: `com.hush.companion`. Chrome/Arc launch an app-bundled Swift executable with the calling extension origin in argv[1]. Both registration manifest and signed app resources must allowlist exact `chrome-extension://<32 a-p chars>/` origins; no wildcard, shell execution or arbitrary file/Keychain access. Reject malformed/unlisted origin before processing or touching Keychain. Native messaging frames: 4-byte native/little-endian UTF-8 byte length + JSON; limit 16 KiB, one request/response per process. No stdout logging.

Requests: strict objects, v=1, id=UUID, op one of:
- `status`: no other fields. Return `{v:1,id,ok:true,available:boolean,reason?:string}`. Hardware/signing availability only, no secret access/prompt.
- `enroll`, `unlock`, `remove`: also require `vaultId` (64 lowercase hex SHA-256 identity of vault format/version/KDF, NOT revision) and `enrollmentId` (UUID supplied by extension).

Successful enroll/unlock: `{v:1,id,ok:true,key:"<base64 of exactly 32 bytes>"}`. Success remove: `{v:1,id,ok:true}`. Error: `{v:1,id,ok:false,code:"cancelled|unavailable|not_enrolled|denied|internal|invalid_request|invalid_origin",error:"safe static explanation"}`. Never echo secret values or passphrase into errors/logs. Request ID must be echoed; malformed requests without valid ID may exit nonzero without a response.

The key is a random **wrapping secret**, NEVER a vault AES key or passphrase. Extension explicitly reauthenticates the vault passphrase, wraps its vault key locally with AES-GCM under this secret, persists only the wrapped ciphertext outside backups, imports released vault keys as non-exportable, and verifies the vault's existing encrypted key check on every unlock. No passwords or raw keys go to extension storage or native files.

`enroll`: create random 32-byte secret in the **data-protection Keychain** (`kSecUseDataProtectionKeychain=true`), generic-password item scoped to calling origin + vaultId + enrollmentId. Use `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` and `.biometryCurrentSet` SecAccessControl, synchronization false. Require Touch ID availability specifically, no OS password fallback. Do not overwrite an existing item. Read back through the protected Keychain query to require biometric authorization before releasing secret. On failed enrollment remove only the item created by this operation. Boolean LAContext success alone is not authorization for unprotected secret retrieval.

`unlock`: read that exact protected item with a fresh LAContext, Touch ID reuse duration zero. No secret cache/session owner; every successful native call independently requires protected key release. Changes to biometric enrollment invalidate the protected item. Locked-out/unavailable/cancelled/missing-item paths fail closed; Hush's passphrase remains recovery.

`remove`: delete only the exact origin/vault/enrollment item; not-found is idempotent success. Does not delete vault data or alter other enrollments.

App bundle/signing: macOS data-protection Keychain restricted entitlements must be authorized by an embedded provisioning profile (Apple TN3137). Packaging validates Developer ID signing, restricted entitlements and installation prerequisites. File-based Keychains, ad-hoc signing and UI-only authentication are not fallback routes for secret release. Automated framing/protocol/Keychain-policy tests use injected fake storage, not real Keychain items or biometric prompts. Signing, installation and browser registration are separate, explicit deployment operations; tests perform none of them.

References:
- https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains
- https://developer.apple.com/documentation/security/restricting-keychain-item-accessibility
- https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
