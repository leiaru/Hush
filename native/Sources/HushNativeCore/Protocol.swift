import Foundation
import CoreFoundation

public enum NativeError: String, Error {
    case cancelled, unavailable, notEnrolled = "not_enrolled", denied, internalError = "internal"
    case invalidRequest = "invalid_request", invalidOrigin = "invalid_origin"
    public var message: String {
        switch self {
        case .cancelled: return "Touch ID was cancelled."
        case .unavailable: return "Touch ID or the signed, provisioned companion is unavailable."
        case .notEnrolled: return "This device enrollment is unavailable. Use your passphrase."
        case .denied: return "Access was not authorized."
        case .internalError: return "The companion could not complete the operation."
        case .invalidRequest: return "Invalid native messaging request."
        case .invalidOrigin: return "This extension is not allowed."
        }
    }
}
public func canonicalOrigin(_ value: String) throws -> String {
    guard value.range(of: "^chrome-extension://[a-p]{32}/?$", options: .regularExpression) != nil else { throw NativeError.invalidOrigin }
    return value.hasSuffix("/") ? value : value + "/"
}
public struct Binding: Equatable, Sendable {
    public let vaultId: String
    public let enrollmentId: String
    public init(vaultId: String, enrollmentId: String) throws {
        guard vaultId.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
              enrollmentId.range(of: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$", options: .regularExpression) != nil
        else { throw NativeError.invalidRequest }
        self.vaultId = vaultId; self.enrollmentId = enrollmentId.lowercased()
    }
    public func account(origin: String) -> String { "\(origin)|\(vaultId)|\(enrollmentId)" }
}
public struct Request {
    public enum Operation: String { case status, enroll, unlock, remove }
    public let id: String
    public let op: Operation
    public let binding: Binding?
    public init(data: Data) throws {
        guard !data.isEmpty, data.count <= Framing.limit,
              let fields = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = fields["v"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version == 1,
              let id = fields["id"] as? String,
              id.range(of: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$", options: .regularExpression) != nil,
              let name = fields["op"] as? String, let op = Operation(rawValue: name)
        else { throw NativeError.invalidRequest }
        let allowed: Set<String> = op == .status ? ["v", "id", "op"] : ["v", "id", "op", "vaultId", "enrollmentId"]
        guard Set(fields.keys) == allowed else { throw NativeError.invalidRequest }
        self.id = id; self.op = op
        if op == .status { binding = nil }
        else {
            guard let vault = fields["vaultId"] as? String, let enrollment = fields["enrollmentId"] as? String else { throw NativeError.invalidRequest }
            binding = try Binding(vaultId: vault, enrollmentId: enrollment)
        }
    }
}
public protocol ProtectedStore {
    func available() -> Bool
    func enroll(_ binding: Binding) throws -> Data
    func unlock(_ binding: Binding) throws -> Data
    func remove(_ binding: Binding) throws
}
public struct Handler {
    private let store: any ProtectedStore
    public init(origin: String, allowedOrigins: [String], store: any ProtectedStore) throws {
        let canonical = try canonicalOrigin(origin)
        guard !allowedOrigins.isEmpty, allowedOrigins.count <= 16,
              try allowedOrigins.allSatisfy({ try canonicalOrigin($0) == $0 }), allowedOrigins.contains(canonical)
        else { throw NativeError.invalidOrigin }
        self.store = store
    }
    public func respond(_ request: Request) -> [String: Any] {
        var response: [String: Any] = ["v": 1, "id": request.id, "ok": true]
        do {
            switch request.op {
            case .status: response["available"] = store.available()
            case .remove: try store.remove(request.binding!)
            case .enroll, .unlock:
                guard store.available() else { throw NativeError.unavailable }
                var secret = try request.op == .enroll ? store.enroll(request.binding!) : store.unlock(request.binding!)
                defer { secret.resetBytes(in: 0..<secret.count) }
                guard secret.count == 32 else { throw NativeError.internalError }
                response["key"] = secret.base64EncodedString()
            }
        } catch {
            let safe = error as? NativeError ?? .internalError
            response = ["v": 1, "id": request.id, "ok": false, "code": safe.rawValue, "error": safe.message]
        }
        return response
    }
    public func cleanupUndeliveredEnrollment(_ request: Request) {
        if request.op == .enroll, let binding = request.binding { try? store.remove(binding) }
    }
}
public enum Framing {
    public static let limit = 16_384
    public static func read(_ read: (Int) throws -> Data) throws -> Data {
        func exact(_ count: Int) throws -> Data {
            var result = Data()
            while result.count < count {
                let part = try read(count - result.count)
                guard !part.isEmpty, part.count <= count - result.count else { throw NativeError.invalidRequest }
                result.append(part)
            }
            return result
        }
        let header = try exact(4)
        let size = Int(UInt32(header[0]) | UInt32(header[1]) << 8 | UInt32(header[2]) << 16 | UInt32(header[3]) << 24)
        guard size > 0, size <= limit else { throw NativeError.invalidRequest }
        return try exact(size)
    }
    public static func encode(_ body: Data) throws -> Data {
        guard !body.isEmpty, body.count <= limit else { throw NativeError.invalidRequest }
        let size = UInt32(body.count)
        var frame = Data([UInt8(truncatingIfNeeded: size), UInt8(truncatingIfNeeded: size >> 8), UInt8(truncatingIfNeeded: size >> 16), UInt8(truncatingIfNeeded: size >> 24)])
        frame.append(body); return frame
    }
}
