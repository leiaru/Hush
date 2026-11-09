import Foundation
import AppKit
import Darwin
import HushNativeCore

// One bounded native-messaging request per process, no daemon/session cache.
// Running the raw SwiftPM/ad-hoc binary intentionally cannot access secrets.
signal(SIGPIPE, SIG_IGN)
do {
    guard CommandLine.arguments.count == 2 else { throw NativeError.invalidOrigin }
    let origin = try canonicalOrigin(CommandLine.arguments[1])
    let identity = try SigningIdentity.inspect()
    let store = try KeychainStore(origin: origin, accessGroup: identity.accessGroup)
    let handler = try Handler(origin: origin, allowedOrigins: identity.allowedOrigins, store: store)
    let data = try Framing.read { try FileHandle.standardInput.read(upToCount: $0) ?? Data() }
    let request = try Request(data: data)
    _ = NSApplication.shared
    NSApplication.shared.setActivationPolicy(.accessory)
    var response = handler.respond(request)
    var body = try JSONSerialization.data(withJSONObject: response, options: [.sortedKeys])
    response["key"] = nil
    var frame = try Framing.encode(body)
    defer { body.resetBytes(in: 0..<body.count); frame.resetBytes(in: 0..<frame.count) }
    do { try FileHandle.standardOutput.write(contentsOf: frame) }
    catch {
        if response["ok"] as? Bool == true { handler.cleanupUndeliveredEnrollment(request) }
        throw NativeError.internalError
    }
} catch {
    // Static, secret-free diagnostics only; stdout must remain framed protocol.
    let safe = error as? NativeError ?? .internalError
    try? FileHandle.standardError.write(contentsOf: Data(("Hush companion: " + safe.message + "\n").utf8))
    exit(1)
}
