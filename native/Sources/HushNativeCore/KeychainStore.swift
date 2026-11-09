import Foundation
import Security
import LocalAuthentication

public enum KeychainPolicy {
    public static let service = "com.hush.companion.wrapping.v1"
    public static func query(origin: String, binding: Binding, accessGroup: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: binding.account(origin: origin),
         kSecUseDataProtectionKeychain as String: true,
         kSecAttrSynchronizable as String: false,
         kSecAttrAccessGroup as String: accessGroup]
    }
    public static func accessControl() throws -> SecAccessControl {
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .biometryCurrentSet, &error) else {
            throw NativeError.unavailable
        }
        return access
    }
    public static func context() -> LAContext {
        let context = LAContext()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        context.localizedFallbackTitle = ""
        context.localizedReason = "unlock your locally encrypted Hush conversations"
        return context
    }
}
public final class KeychainStore: ProtectedStore {
    private let origin: String
    private let group: String
    public init(origin: String, accessGroup: String) throws {
        self.origin = try canonicalOrigin(origin); self.group = accessGroup
    }
    private func query(_ binding: Binding) -> [String: Any] { KeychainPolicy.query(origin: origin, binding: binding, accessGroup: group) }
    public func available() -> Bool {
        let context = KeychainPolicy.context(); defer { context.invalidate() }
        var error: NSError?
        return context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) && context.biometryType == .touchID
    }
    public func enroll(_ binding: Binding) throws -> Data {
        guard available() else { throw NativeError.unavailable }
        var secret = Data(count: 32)
        let random = secret.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        defer { secret.resetBytes(in: 0..<secret.count) }
        guard random == errSecSuccess else { throw NativeError.internalError }
        var attributes = query(binding)
        attributes[kSecAttrAccessControl as String] = try KeychainPolicy.accessControl()
        attributes[kSecValueData as String] = secret
        let status = SecItemAdd(attributes as CFDictionary, nil)
        attributes.removeValue(forKey: kSecValueData as String)
        guard status == errSecSuccess else { throw map(status) } // Never overwrite/delete an existing item.
        do {
            // Read through the actual biometric ACL before releasing any secret.
            // A Boolean authentication prompt is NOT a substitute for key release.
            return try unlock(binding)
        } catch {
            try? remove(binding) // Only the new item successfully added above.
            throw error
        }
    }
    public func unlock(_ binding: Binding) throws -> Data {
        guard available() else { throw NativeError.unavailable }
        let context = KeychainPolicy.context(); defer { context.invalidate() }
        var attributes = query(binding)
        attributes[kSecUseAuthenticationContext as String] = context
        attributes[kSecReturnData as String] = true
        attributes[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        guard status == errSecSuccess else { throw map(status) }
        guard let secret = result as? Data, secret.count == 32 else { throw NativeError.internalError }
        return secret
    }
    public func remove(_ binding: Binding) throws {
        let status = SecItemDelete(query(binding) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw map(status) }
    }
    private func map(_ status: OSStatus) -> NativeError {
        switch status {
        case errSecUserCanceled: return .cancelled
        case errSecItemNotFound: return .notEnrolled
        case errSecInteractionNotAllowed, errSecMissingEntitlement, errSecNotAvailable: return .unavailable
        case errSecAuthFailed, errSecDuplicateItem: return .denied
        default: return .internalError
        }
    }
}
