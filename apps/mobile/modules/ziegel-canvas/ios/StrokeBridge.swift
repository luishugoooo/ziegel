import Foundation
import PencilKit
import UIKit

/// Wire representation of a single `.zcanvas` stroke exchanged over the Expo bridge.
struct WireCanvasStroke: Codable {
  var id: String
  var z: Int
  let ink: String
  let color: String
  let semanticColor: String?
  let seed: UInt32
  let createdMs: Int64
  var transform: [Double]
  let curve: String
  let mask: String?
  let points: [[Double]]
}

struct WireCanvasItem: Codable, Equatable {
  var id: String
  var z: Int
  let kind: String
  let highlightId: String
  var x: Double
  var y: Double
  var width: Double
}

struct WireCanvasFile: Codable {
  let version: Int
  let id: String?
  let width: Double
  let paper: String
  let strokes: [WireCanvasStroke]
  let items: [WireCanvasItem]
}

struct WireHighlightCard: Codable, Equatable {
  let id: String
  let z: Int?
  let highlightId: String
  let x: Double
  let y: Double
  let width: Double
  let color: String
  let quote: String
  let citation: String
  let pageLabel: String?
  let annotation: String?
  let missing: Bool?
}

struct WireCanvasOp: Codable {
  let kind: String
  var id: String?
  let stroke: WireCanvasStroke?
  let transform: [Double]?
  var item: WireCanvasItem?
  var placement: [String: Double]?

  static func add(_ stroke: WireCanvasStroke) -> Self {
    Self(kind: "add-stroke", id: nil, stroke: stroke, transform: nil, item: nil, placement: nil)
  }

  static func delete(_ id: String) -> Self {
    Self(kind: "delete-stroke", id: id, stroke: nil, transform: nil, item: nil, placement: nil)
  }

  static func move(_ id: String, _ matrix: [Double]) -> Self {
    Self(kind: "transform-stroke", id: id, stroke: nil, transform: matrix, item: nil, placement: nil)
  }

  static func upsertItem(_ item: WireCanvasItem) -> Self {
    Self(kind: "upsert-item", id: nil, stroke: nil, transform: nil, item: item, placement: nil)
  }

  static func moveItem(_ id: String, x: Double, y: Double, width: Double) -> Self {
    Self(
      kind: "move-item",
      id: id,
      stroke: nil,
      transform: nil,
      item: nil,
      placement: ["x": x, "y": y, "width": width]
    )
  }

  static func deleteItem(_ id: String) -> Self {
    Self(kind: "delete-item", id: id, stroke: nil, transform: nil, item: nil, placement: nil)
  }
}

struct ItemReplayDelta {
  var upserted: [WireCanvasItem] = []
  var moved: [WireCanvasItem] = []
  var deleted: [String] = []

  var isEmpty: Bool {
    upserted.isEmpty && moved.isEmpty && deleted.isEmpty
  }
}

enum ColorCodec {
  private static let lightTraits = UITraitCollection(userInterfaceStyle: .light)

  private static let semanticTargets: [(name: String, r: Int, g: Int, b: Int)] = [
    ("amber", 0xc8, 0x8c, 0x1e),
    ("ziegel", 0xba, 0x4e, 0x38),
    ("sage", 0x58, 0x82, 0x4c),
    ("slate", 0x47, 0x70, 0x99),
  ]

  /// Normalizes any PencilKit ink UIColor into light-mode sRGB `#rrggbbaa`.
  static func encodeLightSrgb(_ color: UIColor) -> (hex: String, semantic: String?) {
    let resolved = color.resolvedColor(with: lightTraits)
    var r: CGFloat = 0
    var g: CGFloat = 0
    var b: CGFloat = 0
    var a: CGFloat = 1

    if let srgbSpace = CGColorSpace(name: CGColorSpace.sRGB),
       let converted = resolved.cgColor.converted(to: srgbSpace, intent: .defaultIntent, options: nil),
       let comps = converted.components {
      if comps.count >= 4 {
        r = comps[0]; g = comps[1]; b = comps[2]; a = comps[3]
      } else if comps.count >= 2 {
        r = comps[0]; g = comps[0]; b = comps[0]; a = comps[1]
      }
    } else {
      resolved.getRed(&r, green: &g, blue: &b, alpha: &a)
    }

    let ri = max(0, min(255, Int(round(r * 255))))
    let gi = max(0, min(255, Int(round(g * 255))))
    let bi = max(0, min(255, Int(round(b * 255))))
    let ai = max(0, min(255, Int(round(a * 255))))
    let hex = String(format: "#%02x%02x%02x%02x", ri, gi, bi, ai)

    if ri < 55 && gi < 55 && bi < 55 {
      return (hex, "ink")
    }
    for target in semanticTargets {
      if abs(ri - target.r) <= 14 && abs(gi - target.g) <= 14 && abs(bi - target.b) <= 14 {
        return (hex, target.name)
      }
    }
    return (hex, nil)
  }

  static func decodeColor(hex: String) -> UIColor {
    let clean = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
    guard clean.count == 8, let value = UInt32(clean, radix: 16) else {
      return UIColor(red: 0x26 / 255.0, green: 0x1f / 255.0, blue: 0x1a / 255.0, alpha: 1.0)
    }
    let r = CGFloat((value >> 24) & 0xff) / 255.0
    let g = CGFloat((value >> 16) & 0xff) / 255.0
    let b = CGFloat((value >> 8) & 0xff) / 255.0
    let a = CGFloat(value & 0xff) / 255.0
    return UIColor(red: r, green: g, blue: b, alpha: a)
  }
}

/// PencilKit stroke & embedded-item converter and unified identity-based reconciler.
@available(iOS 27.0, *)
final class StrokeReconciler {
  private struct TrackedStroke {
    var native: PKStroke
    var wire: WireCanvasStroke
  }

  // Imported canvas IDs need not be UUIDs. Keep their wire identity intact.
  private var tracked: [String: TrackedStroke] = [:]
  private var wireIDs: [UUID: String] = [:]
  private var trackedItems: [String: WireCanvasItem] = [:]
  private var nextZ = 0
  private var nextItemZ = 0
  private var undoStack: [[WireCanvasOp]] = []
  private var redoStack: [[WireCanvasOp]] = []
  private let maxUndoDepth = 100

  var canUndo: Bool { !undoStack.isEmpty }
  var canRedo: Bool { !redoStack.isEmpty }

  static func mapInkToWire(_ type: PKInkingTool.InkType) -> String {
    switch type {
    case .monoline: return "monoline"
    case .fountainPen: return "fountain"
    case .marker: return "marker"
    default: return "pen"
    }
  }

  static func mapWireToInk(_ ink: String) -> PKInkingTool.InkType {
    switch ink {
    case "monoline": return .monoline
    case "fountain": return .fountainPen
    case "marker": return .marker
    default: return .pen
    }
  }

  static func encodeAffine(_ t: CGAffineTransform) -> [Double] {
    [Double(t.a), Double(t.b), Double(t.c), Double(t.d), Double(t.tx), Double(t.ty)]
  }

  static func decodeAffine(_ arr: [Double]) -> CGAffineTransform {
    guard arr.count == 6 else { return .identity }
    return CGAffineTransform(
      a: CGFloat(arr[0]),
      b: CGFloat(arr[1]),
      c: CGFloat(arr[2]),
      d: CGFloat(arr[3]),
      tx: CGFloat(arr[4]),
      ty: CGFloat(arr[5])
    )
  }

  static func approxEqual(_ a: CGAffineTransform, _ b: CGAffineTransform) -> Bool {
    abs(a.a - b.a) < 1e-4 &&
      abs(a.b - b.b) < 1e-4 &&
      abs(a.c - b.c) < 1e-4 &&
      abs(a.d - b.d) < 1e-4 &&
      abs(a.tx - b.tx) < 0.05 &&
      abs(a.ty - b.ty) < 0.05
  }

  static func toWireStroke(_ stroke: PKStroke, z: Int) -> WireCanvasStroke {
    let colorInfo = ColorCodec.encodeLightSrgb(stroke.ink.color)
    var points: [[Double]] = []
    points.reserveCapacity(stroke.path.count)
    for idx in 0..<stroke.path.count {
      let pt = stroke.path[idx]
      points.append([
        Double(pt.location.x),
        Double(pt.location.y),
        Double(pt.timeOffset * 1000.0),
        Double(pt.size.width),
        Double(pt.size.height),
        Double(pt.opacity),
        Double(pt.force),
        Double(pt.azimuth),
        Double(pt.altitude),
        Double(pt.secondaryScale),
      ])
    }
    return WireCanvasStroke(
      id: stroke.id.uuidString.lowercased(),
      z: z,
      ink: mapInkToWire(stroke.ink.inkType),
      color: colorInfo.hex,
      semanticColor: colorInfo.semantic,
      seed: stroke.randomSeed,
      createdMs: Int64(round(stroke.path.creationDate.timeIntervalSince1970 * 1000.0)),
      transform: encodeAffine(stroke.transform),
      curve: "uniform-cubic-v1",
      mask: nil,
      points: points
    )
  }

  static func toPKStroke(_ wire: WireCanvasStroke, id: UUID) -> PKStroke? {
    guard !wire.points.isEmpty else { return nil }
    let inkType = mapWireToInk(wire.ink)
    let color = ColorCodec.decodeColor(hex: wire.color)
    let ink = PKInk(inkType, color: color)

    var controlPoints: [PKStrokePoint] = []
    controlPoints.reserveCapacity(wire.points.count)
    for pt in wire.points {
      guard pt.count >= 10 else { continue }
      controlPoints.append(
        PKStrokePoint(
          location: CGPoint(x: pt[0], y: pt[1]),
          timeOffset: pt[2] / 1000.0,
          size: CGSize(width: max(0.1, pt[3]), height: max(0.1, pt[4])),
          opacity: CGFloat(max(0.0, min(1.0, pt[5]))),
          force: CGFloat(max(0.0, pt[6])),
          azimuth: CGFloat(pt[7]),
          altitude: CGFloat(pt[8]),
          secondaryScale: CGFloat(max(0.0, pt[9]))
        )
      )
    }
    guard !controlPoints.isEmpty else { return nil }
    let created = Date(timeIntervalSince1970: Double(wire.createdMs) / 1000.0)
    let path = PKStrokePath(controlPoints: controlPoints, creationDate: created)
    let transform = decodeAffine(wire.transform)
    return PKStroke(
      ink: ink,
      path: path,
      transform: transform,
      mask: nil,
      randomSeed: wire.seed,
      id: id,
      renderGroupID: nil,
      renderState: nil
    )
  }

  @discardableResult
  private func insert(_ wire: WireCanvasStroke) -> Bool {
    let uuid = tracked[wire.id]?.native.id ?? UUID(uuidString: wire.id) ?? UUID()
    guard let native = Self.toPKStroke(wire, id: uuid) else { return false }
    wireIDs[uuid] = wire.id
    tracked[wire.id] = TrackedStroke(native: native, wire: wire)
    nextZ = max(nextZ, wire.z + 1)
    return true
  }

  private func remove(_ id: String) -> WireCanvasStroke? {
    guard let removed = tracked.removeValue(forKey: id) else { return nil }
    wireIDs.removeValue(forKey: removed.native.id)
    return removed.wire
  }

  private func move(_ id: String, _ matrix: [Double]) -> [Double]? {
    guard var item = tracked[id] else { return nil }
    let previous = item.wire.transform
    item.native.transform = Self.decodeAffine(matrix)
    item.wire.transform = matrix
    tracked[id] = item
    return previous
  }

  private func insertItem(_ item: WireCanvasItem) {
    trackedItems[item.id] = item
    nextItemZ = max(nextItemZ, item.z + 1)
  }

  private func removeItem(_ id: String) -> WireCanvasItem? {
    trackedItems.removeValue(forKey: id)
  }

  private func updateItemPlacement(_ id: String, x: Double, y: Double, width: Double) -> WireCanvasItem? {
    guard var existing = trackedItems[id] else { return nil }
    let previous = existing
    existing.x = x
    existing.y = y
    existing.width = width
    trackedItems[id] = existing
    return previous
  }

  private func pushUndo(_ inverse: [WireCanvasOp]) {
    guard !inverse.isEmpty else { return }
    undoStack.append(Array(inverse.reversed()))
    if undoStack.count > maxUndoDepth { undoStack.removeFirst() }
    redoStack.removeAll()
  }

  func load(strokes: [WireCanvasStroke], items: [WireCanvasItem], clearUndo: Bool) -> PKDrawing {
    tracked.removeAll(keepingCapacity: true)
    wireIDs.removeAll(keepingCapacity: true)
    trackedItems.removeAll(keepingCapacity: true)
    nextZ = 0
    nextItemZ = 0
    for wire in strokes { insert(wire) }
    for item in items { insertItem(item) }
    if clearUndo {
      undoStack.removeAll()
      redoStack.removeAll()
    }
    return rebuildDrawing()
  }

  func syncItems(_ items: [WireCanvasItem]) {
    trackedItems.removeAll(keepingCapacity: true)
    for item in items { insertItem(item) }
  }

  func recordLocalItemMove(id: String, x: Double, y: Double, width: Double) -> [WireCanvasOp] {
    guard let existing = trackedItems[id] else { return [] }
    let rx = (x * 1000).rounded() / 1000
    let ry = (y * 1000).rounded() / 1000
    let rw = (width * 1000).rounded() / 1000
    if abs(existing.x - rx) < 0.05 && abs(existing.y - ry) < 0.05 && abs(existing.width - rw) < 0.05 {
      return []
    }
    guard let previous = updateItemPlacement(id, x: rx, y: ry, width: rw) else { return [] }
    let op = WireCanvasOp.moveItem(id, x: rx, y: ry, width: rw)
    let inverse = WireCanvasOp.moveItem(id, x: previous.x, y: previous.y, width: previous.width)
    pushUndo([inverse])
    return [op]
  }

  func recordLocalItemDelete(id: String) -> [WireCanvasOp] {
    guard let removed = removeItem(id) else { return [] }
    let op = WireCanvasOp.deleteItem(id)
    let inverse = WireCanvasOp.upsertItem(removed)
    pushUndo([inverse])
    return [op]
  }

  func applyRemoteOps(_ ops: [WireCanvasOp]) -> PKDrawing? {
    var strokesChanged = false
    var deletedStrokes = Set<String>()
    var movedStrokes = Set<String>()
    var deletedItems = Set<String>()
    var movedItems = Set<String>()
    for op in ops {
      switch op.kind {
      case "add-stroke":
        if let wire = op.stroke, insert(wire) { strokesChanged = true }
      case "transform-stroke":
        if let id = op.id, let matrix = op.transform, move(id, matrix) != nil {
          movedStrokes.insert(id)
          strokesChanged = true
        }
      case "delete-stroke":
        if let id = op.id {
          deletedStrokes.insert(id)
          if remove(id) != nil { strokesChanged = true }
        }
      case "upsert-item":
        if let item = op.item {
          insertItem(item)
        }
      case "move-item":
        if let id = op.id,
           let placement = op.placement,
           let x = placement["x"],
           let y = placement["y"],
           let width = placement["width"] {
          if updateItemPlacement(id, x: x, y: y, width: width) != nil {
            movedItems.insert(id)
          }
        }
      case "delete-item":
        if let id = op.id {
          deletedItems.insert(id)
          _ = removeItem(id)
        }
      default: break
      }
    }
    // Never replay an inverse against a deleted or remotely moved stroke or item.
    func valid(_ stack: [[WireCanvasOp]]) -> [[WireCanvasOp]] {
      stack.map { batch in
        batch.filter { op in
          switch op.kind {
          case "add-stroke", "transform-stroke", "delete-stroke":
            guard let id = op.id ?? op.stroke?.id else { return false }
            return !deletedStrokes.contains(id) && !(op.kind == "transform-stroke" && movedStrokes.contains(id))
          case "upsert-item", "move-item", "delete-item":
            guard let id = op.id ?? op.item?.id else { return false }
            return !deletedItems.contains(id) && !(op.kind == "move-item" && movedItems.contains(id))
          default:
            return false
          }
        }
      }.filter { !$0.isEmpty }
    }
    undoStack = valid(undoStack)
    redoStack = valid(redoStack)
    return strokesChanged ? rebuildDrawing() : nil
  }

  func rebuildDrawing() -> PKDrawing {
    let ordered = tracked.values.sorted { a, b in
      a.wire.z != b.wire.z ? a.wire.z < b.wire.z : a.wire.id < b.wire.id
    }
    return PKDrawing(strokes: ordered.map(\.native))
  }

  func diffLocalDrawing(_ strokes: [PKStroke]) -> [WireCanvasOp] {
    var seen = Set<String>()
    var ops: [WireCanvasOp] = []
    var inverse: [WireCanvasOp] = []
    for stroke in strokes {
      let id = wireIDs[stroke.id] ?? stroke.id.uuidString.lowercased()
      seen.insert(id)
      // An unsupported mask must never be mistaken for an erasure.
      guard stroke.mask == nil else { continue }
      if let old = tracked[id] {
        if !Self.approxEqual(old.native.transform, stroke.transform) {
          let matrix = Self.encodeAffine(stroke.transform)
          inverse.append(.move(id, old.wire.transform))
          ops.append(.move(id, matrix))
          _ = move(id, matrix)
        }
      } else {
        let wire = Self.toWireStroke(stroke, z: nextZ)
        nextZ += 1
        tracked[id] = TrackedStroke(native: stroke, wire: wire)
        wireIDs[stroke.id] = id
        ops.append(.add(wire))
        inverse.append(.delete(id))
      }
    }
    for id in tracked.keys.filter({ !seen.contains($0) }).sorted() {
      guard let wire = remove(id) else { continue }
      ops.append(.delete(id))
      inverse.append(.add(wire))
    }
    if !ops.isEmpty {
      pushUndo(inverse)
    }
    return ops
  }

  // A restored stroke or item gets a fresh UUID because CRDT tombstones are permanent.
  // Earlier moves and later redos must now address the same live identity.
  private func retarget(_ replacements: [String: String]) {
    func updated(_ stack: [[WireCanvasOp]]) -> [[WireCanvasOp]] {
      stack.map { batch in
        batch.map { op in
          var copy = op
          if let old = op.id, let fresh = replacements[old] { copy.id = fresh }
          if var item = op.item, let fresh = replacements[item.id] {
            item.id = fresh
            copy.item = item
          }
          return copy
        }
      }
    }
    undoStack = updated(undoStack)
    redoStack = updated(redoStack)
  }

  func replay(redo: Bool) -> (ops: [WireCanvasOp], strokesChanged: Bool, itemDelta: ItemReplayDelta) {
    while let batch = redo ? redoStack.popLast() : undoStack.popLast() {
      var replacements: [String: String] = [:]
      var emitted: [WireCanvasOp] = []
      var inverse: [WireCanvasOp] = []
      var strokesChanged = false
      var itemDelta = ItemReplayDelta()
      for op in batch {
        switch op.kind {
        case "add-stroke":
          guard var wire = op.stroke else { continue }
          let old = wire.id
          wire.id = UUID().uuidString.lowercased()
          guard insert(wire) else { continue }
          replacements[old] = wire.id
          emitted.append(.add(wire))
          inverse.append(.delete(wire.id))
          strokesChanged = true
        case "delete-stroke":
          guard let id = op.id, let wire = remove(id) else { continue }
          emitted.append(op)
          inverse.append(.add(wire))
          strokesChanged = true
        case "transform-stroke":
          guard let id = op.id, let matrix = op.transform,
                let previous = move(id, matrix) else { continue }
          emitted.append(op)
          inverse.append(.move(id, previous))
          strokesChanged = true
        case "upsert-item":
          guard var item = op.item else { continue }
          let old = item.id
          item.id = UUID().uuidString.lowercased()
          insertItem(item)
          replacements[old] = item.id
          emitted.append(.upsertItem(item))
          inverse.append(.deleteItem(item.id))
          itemDelta.upserted.append(item)
        case "delete-item":
          guard let id = op.id, let removed = removeItem(id) else { continue }
          emitted.append(.deleteItem(id))
          inverse.append(.upsertItem(removed))
          itemDelta.deleted.append(id)
        case "move-item":
          guard let id = op.id,
                let placement = op.placement,
                let x = placement["x"],
                let y = placement["y"],
                let width = placement["width"],
                let previous = updateItemPlacement(id, x: x, y: y, width: width),
                let updated = trackedItems[id] else { continue }
          emitted.append(.moveItem(id, x: x, y: y, width: width))
          inverse.append(.moveItem(id, x: previous.x, y: previous.y, width: previous.width))
          itemDelta.moved.append(updated)
        default: break
        }
      }
      if emitted.isEmpty { continue }
      if !replacements.isEmpty { retarget(replacements) }
      if redo { undoStack.append(Array(inverse.reversed())) }
      else { redoStack.append(Array(inverse.reversed())) }
      return (emitted, strokesChanged, itemDelta)
    }
    return ([], false, ItemReplayDelta())
  }
}
