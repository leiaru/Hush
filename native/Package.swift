// swift-tools-version: 6.0
import PackageDescription
let package = Package(
    name: "HushCompanion",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "HushCompanion", targets: ["HushCompanion"])],
    targets: [
        .target(name: "HushNativeCore"),
        .executableTarget(name: "HushCompanion", dependencies: ["HushNativeCore"]),
        .executableTarget(name: "HushNativeCoreTests", dependencies: ["HushNativeCore"], path: "Tests/HushNativeCoreTests")
    ]
)
