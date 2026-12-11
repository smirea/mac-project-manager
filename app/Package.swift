// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "MacProjectManager",
    platforms: [
        .macOS(.v13)
    ],
    products: [
        .executable(name: "MacProjectManager", targets: ["MacProjectManager"])
    ],
    targets: [
        .executableTarget(name: "MacProjectManager")
    ]
)
