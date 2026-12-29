import ExpoModulesCore

public final class ZiegelCanvasModule: Module {
  // React detaches the view ref before effect cleanup. Keep the native session
  // reachable by ID until JS has drained its last unacknowledged revisions.
  @MainActor private var sessions: [String: ZiegelCanvasView] = [:]

  public func definition() -> ModuleDefinition {
    Name("ZiegelCanvas")

    Function("isSupported") { () -> Bool in
      if #available(iOS 27.0, *) {
        return true
      }
      return false
    }

    AsyncFunction("finishSession") { [weak self] (sessionId: String) -> [[String: Any]] in
      MainActor.assumeIsolated {
        self?.sessions.removeValue(forKey: sessionId)?.finishSession() ?? []
      }
    }.runOnQueue(.main)

    View(ZiegelCanvasView.self) { [weak self] in
      Events("onReady", "onLocalOps", "onHistoryChange", "onItemAction", "onError")

      Prop("docId") { (_: ZiegelCanvasView, _: String) in }

      // Run view commands explicitly on the main queue so UIKit / PencilKit access
      // is isolated on MainActor and promises observe the completed edit.
      AsyncFunction("setSession") { [weak self]
        (view: ZiegelCanvasView, docId: String, sessionId: String, writable: Bool, pickerVisible: Bool) in
        MainActor.assumeIsolated {
          self?.sessions[sessionId] = view
          view.setSession(
            docId: docId,
            sessionId: sessionId,
            writable: writable,
            pickerVisible: pickerVisible
          )
        }
      }.runOnQueue(.main)

      AsyncFunction("loadSnapshot") { (view: ZiegelCanvasView, json: String, clearUndo: Bool) in
        MainActor.assumeIsolated { view.loadSnapshot(json: json, clearUndo: clearUndo) }
      }.runOnQueue(.main)

      AsyncFunction("applyRemoteOps") { (view: ZiegelCanvasView, json: String) in
        MainActor.assumeIsolated { view.applyRemoteOps(json: json) }
      }.runOnQueue(.main)

      AsyncFunction("setWidth") { (view: ZiegelCanvasView, width: Double) in
        MainActor.assumeIsolated { view.setWidth(width) }
      }.runOnQueue(.main)

      AsyncFunction("setPaper") { (view: ZiegelCanvasView, paper: String) in
        MainActor.assumeIsolated { view.setPaper(paper) }
      }.runOnQueue(.main)

      AsyncFunction("setCards") { (view: ZiegelCanvasView, json: String) in
        MainActor.assumeIsolated { view.setCards(json: json) }
      }.runOnQueue(.main)

      AsyncFunction("getViewport") { (view: ZiegelCanvasView) -> [String: Double] in
        MainActor.assumeIsolated { view.getViewport() }
      }.runOnQueue(.main)

      AsyncFunction("revealHighlight") { (view: ZiegelCanvasView, highlightId: String) in
        MainActor.assumeIsolated { view.revealHighlight(highlightId) }
      }.runOnQueue(.main)

      AsyncFunction("acknowledge") { (view: ZiegelCanvasView, revision: Int) in
        MainActor.assumeIsolated { view.acknowledge(revision) }
      }.runOnQueue(.main)

      AsyncFunction("undo") { (view: ZiegelCanvasView) in
        MainActor.assumeIsolated { view.performUndo() }
      }.runOnQueue(.main)

      AsyncFunction("redo") { (view: ZiegelCanvasView) in
        MainActor.assumeIsolated { view.performRedo() }
      }.runOnQueue(.main)
    }
  }
}
