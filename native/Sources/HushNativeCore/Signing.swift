import Foundation
import Security

public struct SigningIdentity {
    public let accessGroup: String
    public let allowedOrigins: [String]
    /// Inspect public signature/entitlement metadata only. No Keychain lookup.
    /// Restricted entitlements still require macOS provisioning authorization;
    /// a file's mere existence is never used as authorization for key release.
    public static func inspect(bundle: Bundle = .main) throws -> SigningIdentity {
        guard bundle.bundleURL.pathExtension == "app", let bundleID = bundle.bundleIdentifier,
              FileManager.default.fileExists(atPath: bundle.bundleURL.appendingPathComponent("Contents/embedded.provisionprofile").path)
        else { throw NativeError.unavailable }
        var selfCode: SecCode?, code: SecStaticCode?, requirement: SecRequirement?, metadata: CFDictionary?
        guard SecCodeCopySelf([], &selfCode) == errSecSuccess, let selfCode,
              SecCodeCopyStaticCode(selfCode, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString("anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists" as CFString, [], &requirement) == errSecSuccess,
              let requirement,
              SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSStrictValidate), requirement) == errSecSuccess,
              SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &metadata) == errSecSuccess,
              let info = metadata as? [String: Any],
              let team = info[kSecCodeInfoTeamIdentifier as String] as? String,
              team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil,
              let entitlements = info[kSecCodeInfoEntitlementsDict as String] as? [String: Any],
              let appID = entitlements["com.apple.application-identifier"] as? String,
              appID == "\(team).\(bundleID)",
              entitlements["com.apple.developer.team-identifier"] as? String == team,
              entitlements["com.apple.security.get-task-allow"] as? Bool != true,
              let originsURL = bundle.url(forResource: "allowed-origins", withExtension: "json"),
              let origins = try JSONSerialization.jsonObject(with: Data(contentsOf: originsURL)) as? [String],
              !origins.isEmpty, origins.count <= 16,
              try origins.allSatisfy({ try canonicalOrigin($0) == $0 })
        else { throw NativeError.unavailable }
        return SigningIdentity(accessGroup: appID, allowedOrigins: origins)
    }
}
