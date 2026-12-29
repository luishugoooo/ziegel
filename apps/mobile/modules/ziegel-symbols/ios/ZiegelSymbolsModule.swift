import ExpoModulesCore
import UIKit

public final class ZiegelSymbolView: ExpoView {
  private let imageView = UIImageView()
  private var symbolName = ""
  private var pointSize: CGFloat = 17
  private var symbolWeight: UIImage.SymbolWeight = .regular

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
    imageView.contentMode = .scaleAspectFit
    imageView.translatesAutoresizingMaskIntoConstraints = false
    addSubview(imageView)
    NSLayoutConstraint.activate([
      imageView.centerXAnchor.constraint(equalTo: centerXAnchor),
      imageView.centerYAnchor.constraint(equalTo: centerYAnchor),
      imageView.widthAnchor.constraint(lessThanOrEqualTo: widthAnchor),
      imageView.heightAnchor.constraint(lessThanOrEqualTo: heightAnchor),
    ])
  }

  func setName(_ name: String) {
    symbolName = name
    refresh()
  }

  func setSize(_ size: Double) {
    pointSize = CGFloat(max(8, size))
    refresh()
  }

  func setWeight(_ weight: String) {
    switch weight {
    case "light": symbolWeight = .light
    case "medium": symbolWeight = .medium
    case "semibold": symbolWeight = .semibold
    case "bold": symbolWeight = .bold
    default: symbolWeight = .regular
    }
    refresh()
  }

  func setTintColor(_ color: UIColor?) {
    imageView.tintColor = color
  }

  private func refresh() {
    guard !symbolName.isEmpty else {
      imageView.image = nil
      return
    }
    let config = UIImage.SymbolConfiguration(
      pointSize: pointSize,
      weight: symbolWeight,
      scale: .medium
    )
    imageView.image = UIImage(systemName: symbolName, withConfiguration: config)?
      .withRenderingMode(.alwaysTemplate)
  }
}

public final class ZiegelSymbolsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ZiegelSymbols")

    View(ZiegelSymbolView.self) {
      Prop("name") { (view: ZiegelSymbolView, name: String) in
        view.setName(name)
      }
      Prop("size") { (view: ZiegelSymbolView, size: Double) in
        view.setSize(size)
      }
      Prop("weight") { (view: ZiegelSymbolView, weight: String) in
        view.setWeight(weight)
      }
      Prop("tintColor") { (view: ZiegelSymbolView, color: UIColor?) in
        view.setTintColor(color)
      }
    }
  }
}
