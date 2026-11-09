import Foundation
import Security
import HushNativeCore

final class FakeStore: ProtectedStore {
    var calls: [String] = []
    var ready = true
    var failure: NativeError?
    func available() -> Bool { calls.append("status"); return ready }
    func enroll(_ binding: Binding) throws -> Data { calls.append("enroll"); if let failure { throw failure }; return Data(repeating: 7, count: 32) }
    func unlock(_ binding: Binding) throws -> Data { calls.append("unlock"); if let failure { throw failure }; return Data(repeating: 7, count: 32) }
    func remove(_ binding: Binding) throws { calls.append("remove") }
}
final class ProtocolTests {
    let origin = "chrome-extension://" + String(repeating: "a", count: 32) + "/"
    let vault = String(repeating: "b", count: 64)
    func object(_ op: String) -> [String: Any] {
        var value: [String: Any] = ["v": 1, "id": UUID().uuidString, "op": op]
        if op != "status" { value["vaultId"] = vault; value["enrollmentId"] = UUID().uuidString }
        return value
    }
    func request(_ op: String) throws -> Request { try Request(data: JSONSerialization.data(withJSONObject: object(op))) }
    func testOriginsRejectWebPagesWildcardsPathsAndUnlistedExtensions() throws {
        let store = FakeStore()
        for value in ["https://chatgpt.com/", "chrome-extension://*/", origin + "vault.html", origin + "?x=1", "chrome-extension://" + String(repeating: "q", count: 32) + "/"] {
            XCTAssertThrowsError(try Handler(origin: value, allowedOrigins: [origin], store: store))
        }
        XCTAssertThrowsError(try Handler(origin: origin, allowedOrigins: ["chrome-extension://" + String(repeating: "b", count: 32) + "/"], store: store))
        XCTAssertEqual(store.calls, [])
        XCTAssertEqual(try canonicalOrigin(String(origin.dropLast())), origin)
    }
    func testRequestsRejectExtraFieldsInvalidVersionsAndUnboundedIdentifiers() throws {
        for (field, value) in [("v", true as Any), ("v", 2), ("op", "exec"), ("id", "not-a-uuid"), ("vaultId", "../somewhere"), ("enrollmentId", String(repeating: "a", count: 10000)), ("path", "/tmp/arbitrary")] {
            var input = object("unlock"); input[field] = value
            XCTAssertThrowsError(try Request(data: JSONSerialization.data(withJSONObject: input)))
        }
        XCTAssertThrowsError(try Request(data: Data(repeating: 65, count: 20000)))
        var status = object("status"); status["key"] = "not accepted"
        XCTAssertThrowsError(try Request(data: JSONSerialization.data(withJSONObject: status)))
    }
    func testFramingUsesUTF8ByteLengthAndSupportsShortReads() throws {
        let data = try JSONSerialization.data(withJSONObject: ["synthetic": "🔒 café"])
        var frame = try Framing.encode(data)
        XCTAssertEqual(frame[0], UInt8(data.count))
        let body = try Framing.read { count in let part = frame.prefix(min(count, 2)); frame.removeFirst(part.count); return Data(part) }
        XCTAssertEqual(body, data)
    }
    func testFramingRejectsOversizedZeroAndTruncatedMessagesBeforeAllocation() {
        let frames: [[UInt8]] = [[0, 0, 0, 0], [255, 255, 255, 127], [3, 0, 0, 0, 65], [1, 0]]
        for bytes in frames {
            var input = Data(bytes)
            XCTAssertThrowsError(try Framing.read { count in let part = input.prefix(count); input.removeFirst(part.count); return Data(part) })
        }
    }
    func testStatusNeverReleasesASecretAndEachUnlockCallsProtectedStore() throws {
        let store = FakeStore(), handler = try Handler(origin: origin, allowedOrigins: [origin], store: store)
        let status = handler.respond(try request("status")); XCTAssertNil(status["key"]); XCTAssertEqual(status["available"] as? Bool, true)
        for _ in 0..<2 {
            let request = try request("unlock"), result = handler.respond(request)
            XCTAssertEqual(result["id"] as? String, request.id)
            XCTAssertEqual(Data(base64Encoded: result["key"] as! String)?.count, 32)
        }
        XCTAssertEqual(store.calls.filter { $0 == "unlock" }.count, 2)
    }
    func testCancellationUnavailableAndMissingItemsNeverReturnKey() throws {
        for error in [NativeError.cancelled, .unavailable, .notEnrolled, .denied] {
            let store = FakeStore(); store.failure = error
            let handler = try Handler(origin: origin, allowedOrigins: [origin], store: store)
            let result = handler.respond(try request("unlock"))
            XCTAssertEqual(result["ok"] as? Bool, false); XCTAssertNil(result["key"]); XCTAssertEqual(result["code"] as? String, error.rawValue)
        }
        let store = FakeStore(); store.ready = false
        let handler = try Handler(origin: origin, allowedOrigins: [origin], store: store)
        XCTAssertNil(handler.respond(try request("enroll"))["key"]); XCTAssertEqual(store.calls, ["status"])
    }
    func testDeviceKeychainQueriesBindOriginVaultAndEnrollment() throws {
        let binding = try Binding(vaultId: vault, enrollmentId: UUID().uuidString)
        let query = KeychainPolicy.query(origin: origin, binding: binding, accessGroup: "TESTTEAM01.com.hush.companion")
        XCTAssertEqual(query[kSecUseDataProtectionKeychain as String] as? Bool, true)
        XCTAssertEqual(query[kSecAttrSynchronizable as String] as? Bool, false)
        XCTAssertEqual(query[kSecAttrAccessGroup as String] as? String, "TESTTEAM01.com.hush.companion")
        XCTAssertEqual(query[kSecAttrAccount as String] as? String, binding.account(origin: origin))
        XCTAssertNotEqual(binding.account(origin: origin), binding.account(origin: origin.replacingOccurrences(of: "a", with: "b")))
        XCTAssertNil(query[kSecValueData as String]); XCTAssertNil(query[kSecReturnData as String])
        // Constructing policy/context objects does not access Keychain or show UI.
        XCTAssertNoThrow(try KeychainPolicy.accessControl())
        let context = KeychainPolicy.context(); XCTAssertEqual(context.touchIDAuthenticationAllowableReuseDuration, 0); XCTAssertEqual(context.localizedFallbackTitle, ""); context.invalidate()
    }
    func testRawTestExecutableCannotClaimAProvisionedSigningIdentity() {
        XCTAssertThrowsError(try SigningIdentity.inspect())
    }
    func testUndeliveredEnrollmentCleanupDoesNotTargetUnlockOrStatus() throws {
        let store = FakeStore(), handler = try Handler(origin: origin, allowedOrigins: [origin], store: store)
        handler.cleanupUndeliveredEnrollment(try request("unlock")); handler.cleanupUndeliveredEnrollment(try request("status")); XCTAssertEqual(store.calls, [])
        handler.cleanupUndeliveredEnrollment(try request("enroll")); XCTAssertEqual(store.calls, ["remove"])
    }
}
