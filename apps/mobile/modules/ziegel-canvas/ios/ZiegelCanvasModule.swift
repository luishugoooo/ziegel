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
      Events("onLocalOps", "onHistoryChange", "onItemAction", "onError")

      Prop("docId") { (_: ZiegelCanvasView, _: String) in }

      // Expo schedules view functions on the main queue. Keep each command
      // synchronous on that queue so its promise observes the completed edit.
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
      }

      AsyncFunction("loadSnapshot") { (view: ZiegelCanvasView, json: String, clearUndo: Bool) in
        MainActor.assumeIsolated { view.loadSnapshot(json: json, clearUndo: clearUndo) }
      }

      AsyncFunction("applyRemoteOps") { (view: ZiegelCanvasView, json: String) in
        MainActor.assumeIsolated { view.applyRemoteOps(json: json) }
      }

      AsyncFunction("setWidth") { (view: ZiegelCanvasView, width: Double) in
        MainActor.assumeIsolated { view.setWidth(width) }
      }

      AsyncFunction("setPaper") { (view: ZiegelCanvasView, paper: String) in
        MainActor.assumeIsolated { view.setPaper(paper) }
      }

      AsyncFunction("setCards") { (view: ZiegelCanvasView, json: String) in
        MainActor.assumeIsolated { view.setCards(json: json) }
      }

      AsyncFunction("acknowledge") { (view: ZiegelCanvasView, revision: Int) in
        MainActor.assumeIsolated { view.acknowledge(revision) }
      }

      AsyncFunction("finishSession") { (view: ZiegelCanvasView) in
        MainActor.assumeIsolated { view.finishSession() }
      }

      AsyncFunction("undo") { (view: ZiegelCanvasView) in
        MainActor.assumeIsolated { view.performUndo() }
      }

      AsyncFunction("redo") { (view: ZiegelCanvasView) in
        MainActor.assumeIsolated { view.performRedo() }
      }
    }
  }
}
