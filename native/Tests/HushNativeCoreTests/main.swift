import Foundation

// Framework-free equivalents for this small suite: XCTest is not distributed
// with standalone Command Line Tools. Assertions are always active, including
// release builds. A failure exits nonzero; no real Keychain store is invoked.
func XCTAssertEqual<T: Equatable>(_ lhs: @autoclosure () throws -> T, _ rhs: @autoclosure () throws -> T, file: StaticString = #file, line: UInt = #line) {
    do { if try lhs() != rhs() { fatalError("Equality assertion failed", file: file, line: line) } }
    catch { fatalError("Unexpected error: \(error)", file: file, line: line) }
}
func XCTAssertNotEqual<T: Equatable>(_ lhs: @autoclosure () throws -> T, _ rhs: @autoclosure () throws -> T, file: StaticString = #file, line: UInt = #line) {
    do { if try lhs() == rhs() { fatalError("Inequality assertion failed", file: file, line: line) } }
    catch { fatalError("Unexpected error: \(error)", file: file, line: line) }
}
func XCTAssertNil<T>(_ value: @autoclosure () throws -> T?, file: StaticString = #file, line: UInt = #line) {
    do { if try value() != nil { fatalError("Nil assertion failed", file: file, line: line) } }
    catch { fatalError("Unexpected error: \(error)", file: file, line: line) }
}
func XCTAssertThrowsError<T>(_ value: @autoclosure () throws -> T, file: StaticString = #file, line: UInt = #line) {
    do { _ = try value() } catch { return }
    fatalError("Expected an error", file: file, line: line)
}
func XCTAssertNoThrow<T>(_ value: @autoclosure () throws -> T, file: StaticString = #file, line: UInt = #line) {
    do { _ = try value() } catch { fatalError("Unexpected error: \(error)", file: file, line: line) }
}

let suite = ProtocolTests()
let tests: [(String, () throws -> Void)] = [
    ("exact origin allowlist", suite.testOriginsRejectWebPagesWildcardsPathsAndUnlistedExtensions),
    ("strict bounded requests", suite.testRequestsRejectExtraFieldsInvalidVersionsAndUnboundedIdentifiers),
    ("UTF-8 framing and short reads", suite.testFramingUsesUTF8ByteLengthAndSupportsShortReads),
    ("invalid frame rejection", suite.testFramingRejectsOversizedZeroAndTruncatedMessagesBeforeAllocation),
    ("status without secrets and fresh protected reads", suite.testStatusNeverReleasesASecretAndEachUnlockCallsProtectedStore),
    ("cancelled/unavailable/missing items fail closed", suite.testCancellationUnavailableAndMissingItemsNeverReturnKey),
    ("device-only Keychain query and policy construction", suite.testDeviceKeychainQueriesBindOriginVaultAndEnrollment),
    ("unprovisioned executable rejection", suite.testRawTestExecutableCannotClaimAProvisionedSigningIdentity),
    ("scoped undelivered enrollment cleanup", suite.testUndeliveredEnrollmentCleanupDoesNotTargetUnlockOrStatus),
]
for (name, test) in tests {
    do { try test(); print("PASS: \(name)") }
    catch { fatalError("FAIL: \(name): \(error)") }
}
print("\(tests.count) native protocol/policy tests passed; no live Keychain access or biometric prompts.")
