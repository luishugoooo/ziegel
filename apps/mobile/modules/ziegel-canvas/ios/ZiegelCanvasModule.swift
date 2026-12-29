import ExpoModulesCore

public final class ZiegelCanvasModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ZiegelCanvas")

    Function("isSupported") { () -> Bool in
      if #available(iOS 27.0, *) {
        return true
      }
      return false
    }

    View(ZiegelCanvasView.self) {
      Events("onReady", "onLocalOps", "onHistoryChange", "onItemAction", "onError")

      Prop("docId") { (_: ZiegelCanvasView, _: String) in }

      // Run view commands explicitly on the main queue so UIKit / PencilKit access
      // is isolated on MainActor and promises observe the completed edit.
      AsyncFunction("setSession") {
        (view: ZiegelCanvasView, docId: String, sessionId: String, writable: Bool, pickerVisible: Bool) in
        MainActor.assumeIsolated {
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

      AsyncFunction("acknowledge") { (view: ZiegelCanvasView, revision: Int) in
        MainActor.assumeIsolated { view.acknowledge(revision) }
      }.runOnQueue(.main)

      AsyncFunction("finishSession") { (view: ZiegelCanvasView) in
        MainActor.assumeIsolated { view.finishSession() }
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
