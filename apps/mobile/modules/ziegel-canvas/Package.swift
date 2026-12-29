// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "ziegel-canvas",
  platforms: [
    .iOS("16.4")
  ],
  products: [
    .library(name: "ZiegelCanvas", targets: ["ZiegelCanvas"])
  ],
  dependencies: [
    .package(path: "../ExpoModulesCoreHeaders")
  ],
  targets: [
    .target(
      name: "ZiegelCanvas",
      dependencies: [
        .product(name: "ExpoModulesCoreHeaders", package: "ExpoModulesCoreHeaders")
      ],
      path: "ios",
      exclude: ["ZiegelCanvas.podspec"],
      linkerSettings: [
        .linkedFramework("PencilKit"),
        .linkedFramework("UIKit"),
        .linkedFramework("QuartzCore")
      ]
    )
  ],
  swiftLanguageModes: [.v5]
)
