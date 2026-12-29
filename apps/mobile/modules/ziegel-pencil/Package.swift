// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "ziegel-pencil",
  platforms: [
    .iOS("16.4")
  ],
  products: [
    .library(name: "ZiegelPencil", targets: ["ZiegelPencil"])
  ],
  dependencies: [
    .package(path: "../ExpoModulesCoreHeaders")
  ],
  targets: [
    .target(
      name: "ZiegelPencil",
      dependencies: [
        .product(name: "ExpoModulesCoreHeaders", package: "ExpoModulesCoreHeaders")
      ],
      path: "ios",
      exclude: ["ZiegelPencil.podspec"],
      linkerSettings: [
        .linkedFramework("UIKit")
      ]
    )
  ],
  swiftLanguageModes: [.v5]
)
