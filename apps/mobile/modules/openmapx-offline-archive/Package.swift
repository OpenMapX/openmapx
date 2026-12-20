// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "OfflineArchiveStore",
  platforms: [.macOS(.v13)],
  targets: [
    .target(
      name: "OfflineArchiveStore",
      path: "ios",
      exclude: [
        "Tests",
        "OpenMapXOfflineArchiveModule.swift",
        "OpenMapXOfflineArchive.podspec",
        "PrivacyInfo.xcprivacy",
      ],
      sources: ["ArchiveStore.swift"]
    ),
    .testTarget(
      name: "OfflineArchiveStoreTests",
      dependencies: ["OfflineArchiveStore"],
      path: "ios/Tests"
    ),
  ]
)
