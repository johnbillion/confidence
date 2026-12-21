// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "ConfidenceCore",
    platforms: [.macOS(.v26)],
    products: [
        .library(name: "ConfidenceCore", targets: ["ConfidenceCore"]),
    ],
    targets: [
        .target(name: "ConfidenceCore"),
        .testTarget(name: "ConfidenceCoreTests", dependencies: ["ConfidenceCore"]),
    ]
)
