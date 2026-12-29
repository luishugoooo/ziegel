// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "ziegel-symbols",
  platforms: [
    .iOS("16.4")
  ],
  products: [
    .library(name: "ZiegelSymbols", targets: ["ZiegelSymbols"])
  ],
  dependencies: [
    .package(path: "../ExpoModulesCoreHeaders")
  ],
  targets: [
    .target(
      name: "ZiegelSymbols",
      dependencies: [
        .product(name: "ExpoModulesCoreHeaders", package: "ExpoModulesCoreHeaders")
      ],
      path: "ios",
      exclude: ["ZiegelSymbols.podspec"],
      linkerSettings: [
        .linkedFramework("UIKit")
      ]
    )
  ],
  swiftLanguageModes: [.v5]
)
