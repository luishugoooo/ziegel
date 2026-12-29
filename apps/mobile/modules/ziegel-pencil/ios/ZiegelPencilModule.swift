import ExpoModulesCore
import UIKit

public final class ZiegelPencilModule: Module {
  private let handler = PencilHandler()

  public func definition() -> ModuleDefinition {
    Name("ZiegelPencil")
    Events("shortcut")

    Function("setSuspended") { [weak self] (suspended: Bool) in
      DispatchQueue.main.async {
        self?.handler.setSuspended(suspended)
      }
    }

    OnStartObserving { [weak self] in
      DispatchQueue.main.async { [weak self] in
        guard let self, let view = self.appContext?.utilities?.currentViewController()?.view else { return }
        self.handler.attach(to: view) { [weak self] action in
          self?.sendEvent("shortcut", ["action": action])
        }
      }
    }
    OnStopObserving { [weak self] in
      DispatchQueue.main.async { [weak self] in
        self?.handler.detach()
      }
    }
  }
}

private final class PencilHandler: NSObject, UIPencilInteractionDelegate {
  private var interaction: UIPencilInteraction?
  private var shortcut: ((String) -> Void)?
  private var suspended = false

  func setSuspended(_ value: Bool) {
    suspended = value
    interaction?.isEnabled = !value
  }

  func attach(to view: UIView, shortcut: @escaping (String) -> Void) {
    detach()
    let pencil = UIPencilInteraction()
    pencil.delegate = self
    pencil.isEnabled = !suspended
    view.addInteraction(pencil)
    interaction = pencil
    self.shortcut = shortcut
  }

  func detach() {
    if let interaction {
      interaction.view?.removeInteraction(interaction)
    }
    interaction = nil
    shortcut = nil
  }

  func pencilInteractionDidTap(_ interaction: UIPencilInteraction) {
    guard !suspended else { return }
    switch UIPencilInteraction.preferredTapAction {
    case .switchEraser: shortcut?("eraser")
    case .switchPrevious: shortcut?("previous")
    case .showColorPalette: shortcut?("color")
    default: break
    }
  }
}
