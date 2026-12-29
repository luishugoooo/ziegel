// swift-tools-version: 6.2
import PackageDescription

let package = Package(
  name: "ziegel-loro",
  platforms: [
    .iOS("16.4")
  ],
  products: [
    .library(name: "ZiegelLoro", targets: ["ZiegelLoro"])
  ],
  dependencies: [
    .package(path: "../ExpoModulesCoreHeaders"),
    .package(url: "https://github.com/loro-dev/loro-swift.git", from: "1.19.1")
  ],
  targets: [
    .target(
      name: "ZiegelLoro",
      dependencies: [
        .product(name: "ExpoModulesCoreHeaders", package: "ExpoModulesCoreHeaders"),
        .product(name: "Loro", package: "loro-swift")
      ],
      path: "ios",
      exclude: ["ZiegelLoro.podspec"]
    )
  ],
  swiftLanguageModes: [.v5]
)
