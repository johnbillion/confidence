// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "ConfidenceCore",
    platforms: [.macOS(.v26)],
    products: [
        .library(name: "ConfidenceCore", targets: ["ConfidenceCore"]),
    ],
    dependencies: [
        // Tests only: reads the shared scenario files. Pinned to a release that has been out for months.
        .package(url: "https://github.com/jpsim/Yams.git", exact: "6.2.2"),
        // Parses chat messages (CommonMark with GFM tables and strikethrough, as on Android).
        .package(url: "https://github.com/swiftlang/swift-markdown.git", exact: "0.9.0"),
    ],
    targets: [
        .target(name: "ConfidenceCore", dependencies: [.product(name: "Markdown", package: "swift-markdown")]),
        .testTarget(name: "ConfidenceCoreTests", dependencies: ["ConfidenceCore", .product(name: "Yams", package: "Yams")]),
    ]
)
