import ExpoModulesCore
import Foundation
import Loro

// MARK: - Errors & Helpers

private enum ZiegelLoroError: Error, LocalizedError {
  case freed
  case invalidTreeId(String)
  case invalidJson(String)
  case invalidPeerId(String)
  case unsupportedContainerTreeValue

  var errorDescription: String? {
    switch self {
    case .freed: return "Loro handle has been freed."
    case .invalidTreeId(let id): return "Invalid Loro TreeID: \(id)"
    case .invalidJson(let msg): return "Invalid JSON value: \(msg)"
    case .invalidPeerId(let id): return "Invalid Loro PeerID: \(id)"
    case .unsupportedContainerTreeValue: return "Unsupported container tree value."
    }
  }
}

private func parseTreeId(_ raw: String) throws -> TreeId {
  let parts = raw.split(separator: "@", maxSplits: 1)
  guard parts.count == 2,
    let counter = Int32(parts[0]),
    let peer = UInt64(parts[1])
  else {
    throw ZiegelLoroError.invalidTreeId(raw)
  }
  return TreeId(peer: peer, counter: counter)
}

private func formatTreeId(_ id: TreeId) -> String {
  "\(id.counter)@\(id.peer)"
}

private func parseTreeParent(_ raw: String?) throws -> TreeParentId {
  guard let raw, !raw.isEmpty else { return .root }
  return .node(id: try parseTreeId(raw))
}

// MARK: - JSON <-> LoroValue

private enum JsonInput: Decodable {
  case null
  case bool(Bool)
  case int(Int64)
  case double(Double)
  case string(String)
  case binary(Data)
  case array([JsonInput])
  case object([String: JsonInput])

  init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if container.decodeNil() {
      self = .null
    } else if let b = try? container.decode(Bool.self) {
      self = .bool(b)
    } else if let i = try? container.decode(Int64.self) {
      self = .int(i)
    } else if let d = try? container.decode(Double.self) {
      self = .double(d)
    } else if let s = try? container.decode(String.self) {
      if s.hasPrefix("\0\0") {
        self = .string(String(s.dropFirst()))
      } else if s.hasPrefix("\0b"), let bytes = Data(base64Encoded: String(s.dropFirst(2))) {
        self = .binary(bytes)
      } else if s == "\0NaN" {
        self = .double(.nan)
      } else if s == "\0Infinity" || s == "\0-Infinity" {
        self = .double(s == "\0Infinity" ? .infinity : -.infinity)
      } else {
        self = .string(s)
      }
    } else if let arr = try? container.decode([JsonInput].self) {
      self = .array(arr)
    } else if let obj = try? container.decode([String: JsonInput].self) {
      self = .object(obj)
    } else {
      throw ZiegelLoroError.invalidJson("Unsupported JSON token")
    }
  }

  func toLoroValue() -> LoroValue {
    switch self {
    case .null: return .null
    case .bool(let b): return .bool(value: b)
    case .int(let i): return .i64(value: i)
    case .double(let d): return .double(value: d)
    case .string(let s): return .string(value: s)
    case .binary(let data): return .binary(value: data)
    case .array(let arr): return .list(value: arr.map { $0.toLoroValue() })
    case .object(let obj): return .map(value: obj.mapValues { $0.toLoroValue() })
    }
  }
}

private func decodeJsonToLoroValue(_ json: String) throws -> LoroValue {
  guard let data = json.data(using: .utf8) else {
    throw ZiegelLoroError.invalidJson("Invalid UTF-8")
  }
  return try JSONDecoder().decode(JsonInput.self, from: data).toLoroValue()
}

private func escapeJsonString(_ s: String) -> String {
  var out = "\""
  out.reserveCapacity(s.count + 2)
  for scalar in s.unicodeScalars {
    switch scalar.value {
    case 0x22: out += "\\\""
    case 0x5C: out += "\\\\"
    case 0x08: out += "\\b"
    case 0x0C: out += "\\f"
    case 0x0A: out += "\\n"
    case 0x0D: out += "\\r"
    case 0x09: out += "\\t"
    case 0x00..<0x20:
      out += String(format: "\\u%04x", scalar.value)
    default:
      out.unicodeScalars.append(scalar)
    }
  }
  out += "\""
  return out
}

private func encodeLoroValueToJson(_ value: LoroValue) throws -> String {
  switch value {
  case .null:
    return "null"
  case .bool(let b):
    return b ? "true" : "false"
  case .i64(let i):
    return String(i)
  case .double(let d):
    guard d.isFinite else { throw ZiegelLoroError.unsupportedContainerTreeValue }
    return String(d)
  case .string(let s):
    return escapeJsonString(s)
  case .binary:
    throw ZiegelLoroError.unsupportedContainerTreeValue
  case .list(let items):
    let parts = try items.map { try encodeLoroValueToJson($0) }
    return "[\(parts.joined(separator: ","))]"
  case .map(let dict):
    let parts = try dict.map { key, val in
      "\(escapeJsonString(key)):\(try encodeLoroValueToJson(val))"
    }
    return "{\(parts.joined(separator: ","))}"
  case .container:
    throw ZiegelLoroError.unsupportedContainerTreeValue
  }
}

private func encodeMapContainerTree(_ map: LoroMap, depth: Int = 0) throws -> String {
  if depth > 32 { throw ZiegelLoroError.unsupportedContainerTreeValue }
  var parts: [String] = []
  let keys = map.keys()
  parts.reserveCapacity(keys.count)
  for key in keys {
    guard let voc = map.get(key: key) else { continue }
    let encodedKey = escapeJsonString(key)
    if voc.isContainer() {
      guard let childMap = voc.asLoroMap() else {
        throw ZiegelLoroError.unsupportedContainerTreeValue
      }
      parts.append("\(encodedKey):\(try encodeMapContainerTree(childMap, depth: depth + 1))")
    } else if let val = voc.asValue() {
      let json = try encodeLoroValueToJson(val)
      parts.append("\(encodedKey):{\"type\":\"Value\",\"value\":\(json)}")
    }
  }
  return "{\"type\":\"Map\",\"value\":{\(parts.joined(separator: ","))}}"
}

// Keep JSON-only metadata on the fast path. For nested binary registers,
// use typed leaves so a byte buffer can never become an ordinary string.
private func encodeRegister(_ value: LoroValue) throws -> [String: Any] {
  if case .binary(let data) = value { return ["k": "b", "v": data] }
  if let json = try? encodeLoroValueToJson(value) { return ["k": "j", "v": json] }
  switch value {
  case .map(let fields):
    let entries: [[Any]] = try fields.map { key, child in [key, try encodeRegister(child)] }
    return ["k": "object", "v": entries]
  case .list(let items):
    return ["k": "array", "v": try items.map(encodeRegister)]
  case .double(let number):
    return ["k": "number", "v": number]
  default:
    throw ZiegelLoroError.unsupportedContainerTreeValue
  }
}

private func encodeValueOrContainer(_ voc: ValueOrContainer?) throws -> [String: Any] {
  guard let voc else {
    return ["k": "u"]
  }
  if voc.isContainer() {
    if let m = voc.asLoroMap() {
      return ["k": "m", "v": NativeLoroMap(m)]
    }
    if let t = voc.asLoroText() {
      return ["k": "t", "v": NativeLoroText(t)]
    }
    if let tr = voc.asLoroTree() {
      return ["k": "tr", "v": NativeLoroTree(tr)]
    }
    return ["k": "u"]
  }
  if let val = voc.asValue() {
    return try encodeRegister(val)
  }
  return ["k": "u"]
}

// MARK: - SharedObjects

public final class NativeVersionVector: SharedObject {
  var vv: VersionVector?

  public override init() {
    self.vv = VersionVector()
    super.init()
  }

  init(_ vv: VersionVector) {
    self.vv = vv
    super.init()
  }

  func require() throws -> VersionVector {
    guard let vv else { throw ZiegelLoroError.freed }
    return vv
  }

  func releaseHandle() {
    vv = nil
  }
}

public final class NativeLoroMap: SharedObject {
  var map: LoroMap?

  public override init() {
    self.map = nil
    super.init()
  }

  init(_ map: LoroMap) {
    self.map = map
    super.init()
  }

  func require() throws -> LoroMap {
    guard let map else { throw ZiegelLoroError.freed }
    return map
  }

  func releaseHandle() {
    map = nil
  }
}

public final class NativeLoroText: SharedObject {
  var text: LoroText?

  public override init() {
    self.text = nil
    super.init()
  }

  init(_ text: LoroText) {
    self.text = text
    super.init()
  }

  func require() throws -> LoroText {
    guard let text else { throw ZiegelLoroError.freed }
    return text
  }

  func releaseHandle() {
    text = nil
  }
}

public final class NativeLoroTree: SharedObject {
  var tree: LoroTree?

  public override init() {
    self.tree = nil
    super.init()
  }

  init(_ tree: LoroTree) {
    self.tree = tree
    super.init()
  }

  func require() throws -> LoroTree {
    guard let tree else { throw ZiegelLoroError.freed }
    return tree
  }

  func releaseHandle() {
    tree = nil
  }
}

public final class NativeLoroDoc: SharedObject {
  var doc: LoroDoc?

  public override init() {
    self.doc = LoroDoc()
    super.init()
  }

  init(_ doc: LoroDoc) {
    self.doc = doc
    super.init()
  }

  func require() throws -> LoroDoc {
    guard let doc else { throw ZiegelLoroError.freed }
    return doc
  }

  func releaseHandle() {
    doc = nil
  }
}

// MARK: - Span / Frontier JSON payloads

private struct SpanInput: Decodable {
  let peer: String
  let counter: Int32
  let len: Int32
}

private struct FrontierInput: Decodable {
  let peer: String
  let counter: Int32
}

// MARK: - Expo Module

public final class ZiegelLoroModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ZiegelLoro")

    Class("NativeVersionVector", NativeVersionVector.self) {
      Constructor { () -> NativeVersionVector in
        NativeVersionVector()
      }

      Function("setEnd") { (obj: NativeVersionVector, peer: String, counter: Int32) throws in
        guard let peerId = UInt64(peer) else { throw ZiegelLoroError.invalidPeerId(peer) }
        try obj.require().setEnd(id: Id(peer: peerId, counter: counter))
      }

      Function("toEntries") { (obj: NativeVersionVector) throws -> [[Any]] in
        let map = try obj.require().toHashmap()
        return map.map { [String($0.key), Int($0.value)] }
      }

      Function("compare") { (obj: NativeVersionVector, other: NativeVersionVector) throws -> Int? in
        guard let ordering = try obj.require().partialCmp(other: try other.require()) else {
          return nil
        }
        switch ordering {
        case .less: return -1
        case .equal: return 0
        case .greater: return 1
        }
      }

      Function("encode") { (obj: NativeVersionVector) throws -> Data in
        try obj.require().encode()
      }

      Function("merge") { (obj: NativeVersionVector, other: NativeVersionVector) throws in
        try obj.require().merge(other: try other.require())
      }

      Function("free") { (obj: NativeVersionVector) in
        obj.releaseHandle()
      }
    }

    Class("NativeLoroDoc", NativeLoroDoc.self) {
      Constructor { () -> NativeLoroDoc in
        NativeLoroDoc()
      }

      Function("setRecordTimestamp") { (obj: NativeLoroDoc, record: Bool) throws in
        try obj.require().setRecordTimestamp(record: record)
      }

      Function("setChangeMergeInterval") { (obj: NativeLoroDoc, interval: Int64) throws in
        try obj.require().setChangeMergeInterval(interval: interval)
      }

      Function("peerId") { (obj: NativeLoroDoc) throws -> String in
        String(try obj.require().peerId())
      }

      Function("importBytes") { (obj: NativeLoroDoc, bytes: Data) throws -> Bool in
        let status = try obj.require().import(bytes: bytes)
        return !(status.pending?.isEmpty ?? true)
      }

      Function("exportSnapshot") { (obj: NativeLoroDoc) throws -> Data in
        try obj.require().export(mode: .snapshot)
      }

      Function("exportUpdates") { (obj: NativeLoroDoc, from: NativeVersionVector?) throws -> Data in
        let vv = try from?.require() ?? VersionVector()
        return try obj.require().export(mode: .updates(from: vv))
      }

      Function("exportUpdatesInRange") { (obj: NativeLoroDoc, spansJson: String) throws -> Data in
        guard let data = spansJson.data(using: .utf8) else {
          throw ZiegelLoroError.invalidJson("Invalid spans JSON")
        }
        let inputs = try JSONDecoder().decode([SpanInput].self, from: data)
        let spans: [IdSpan] = try inputs.map { item in
          guard let peer = UInt64(item.peer) else {
            throw ZiegelLoroError.invalidPeerId(item.peer)
          }
          let (end, overflow) = item.counter.addingReportingOverflow(item.len)
          guard item.counter >= 0, item.len > 0, !overflow else {
            throw ZiegelLoroError.invalidJson("Invalid update range")
          }
          return IdSpan(peer: peer, counter: CounterSpan(start: item.counter, end: end))
        }
        return try obj.require().exportUpdatesInRange(spans: spans)
      }

      Function("oplogVersion") { (obj: NativeLoroDoc) throws -> NativeVersionVector in
        NativeVersionVector(try obj.require().oplogVv())
      }

      Function("getMap") { (obj: NativeLoroDoc, name: String) throws -> NativeLoroMap in
        NativeLoroMap(try obj.require().getMap(id: name))
      }

      Function("getText") { (obj: NativeLoroDoc, name: String) throws -> NativeLoroText in
        NativeLoroText(try obj.require().getText(id: name))
      }

      Function("getTree") { (obj: NativeLoroDoc, name: String) throws -> NativeLoroTree in
        NativeLoroTree(try obj.require().getTree(id: name))
      }

      Function("commit") { (obj: NativeLoroDoc, message: String?) throws in
        let doc = try obj.require()
        if let message {
          doc.setNextCommitMessage(msg: message)
        }
        doc.commit()
      }

      Function("fork") { (obj: NativeLoroDoc) throws -> NativeLoroDoc in
        NativeLoroDoc(try obj.require().fork())
      }

      Function("forkAt") { (obj: NativeLoroDoc, frontiersJson: String) throws -> NativeLoroDoc in
        guard let data = frontiersJson.data(using: .utf8) else {
          throw ZiegelLoroError.invalidJson("Invalid frontiers JSON")
        }
        let inputs = try JSONDecoder().decode([FrontierInput].self, from: data)
        let ids: [Id] = try inputs.map { item in
          guard let peer = UInt64(item.peer) else {
            throw ZiegelLoroError.invalidPeerId(item.peer)
          }
          return Id(peer: peer, counter: item.counter)
        }
        let forked = try obj.require().forkAt(frontiers: Frontiers.fromIds(ids: ids))
        return NativeLoroDoc(forked)
      }

      Function("vvToFrontiers") { (obj: NativeLoroDoc, vv: NativeVersionVector) throws -> String in
        let frontiers = try obj.require().vvToFrontiers(vv: try vv.require())
        let parts = frontiers.toVec().map { id in
          "{\"peer\":\(escapeJsonString(String(id.peer))),\"counter\":\(id.counter)}"
        }
        return "[\(parts.joined(separator: ","))]"
      }

      Function("getAllChangesJson") { (obj: NativeLoroDoc) throws -> String in
        let doc = try obj.require()
        let vvMap = doc.oplogVv().toHashmap()
        var peerParts: [String] = []
        for (peer, endCounter) in vvMap {
          var changes: [String] = []
          var c: Int32 = 0
          while c < endCounter {
            guard let meta = doc.getChange(id: Id(peer: peer, counter: c)) else { break }
            let depsJson = meta.deps.toVec().map { dep in
              "{\"peer\":\(escapeJsonString(String(dep.peer))),\"counter\":\(dep.counter)}"
            }.joined(separator: ",")
            let msgField = meta.message.map { ",\"message\":\(escapeJsonString($0))" } ?? ""
            changes.append(
              "{\"peer\":\(escapeJsonString(String(meta.id.peer))),\"counter\":\(meta.id.counter),\"length\":\(meta.len),\"lamport\":\(meta.lamport),\"timestamp\":\(meta.timestamp),\"deps\":[\(depsJson)]\(msgField)}"
            )
            let step = Int32(max(1, meta.len))
            c = c.addingReportingOverflow(step).overflow ? endCounter : c + step
          }
          peerParts.append("\(escapeJsonString(String(peer))):[\(changes.joined(separator: ","))]")
        }
        return "{\(peerParts.joined(separator: ","))}"
      }

      Function("toContainerTreeJson") { (obj: NativeLoroDoc, roots: [String]) throws -> String in
        let doc = try obj.require()
        var parts: [String] = []
        parts.reserveCapacity(roots.count)
        for root in roots {
          let map = doc.getMap(id: root)
          parts.append("\(escapeJsonString(root)):\(try encodeMapContainerTree(map))")
        }
        return "{\(parts.joined(separator: ","))}"
      }

      Function("free") { (obj: NativeLoroDoc) in
        obj.releaseHandle()
      }
    }

    Class("NativeLoroMap", NativeLoroMap.self) {
      Function("get") { (obj: NativeLoroMap, key: String) throws -> [String: Any] in
        try encodeValueOrContainer(try obj.require().get(key: key))
      }

      Function("setJson") { (obj: NativeLoroMap, key: String, json: String) throws in
        let value = try decodeJsonToLoroValue(json)
        try obj.require().insert(key: key, v: value)
      }

      Function("setBytes") { (obj: NativeLoroMap, key: String, bytes: Data) throws in
        try obj.require().insert(key: key, v: LoroValue.binary(value: bytes))
      }

      Function("delete") { (obj: NativeLoroMap, key: String) throws in
        try obj.require().delete(key: key)
      }

      Function("clear") { (obj: NativeLoroMap) throws in
        try obj.require().clear()
      }

      Function("keys") { (obj: NativeLoroMap) throws -> [String] in
        try obj.require().keys()
      }

      Function("size") { (obj: NativeLoroMap) throws -> Int in
        Int(try obj.require().len())
      }

      Function("entries") { (obj: NativeLoroMap) throws -> [[Any]] in
        let map = try obj.require()
        let keys = map.keys()
        var out: [[Any]] = []
        out.reserveCapacity(keys.count)
        for key in keys {
          let encoded = try encodeValueOrContainer(map.get(key: key))
          out.append([key, encoded])
        }
        return out
      }

      Function("values") { (obj: NativeLoroMap) throws -> [[String: Any]] in
        let map = try obj.require()
        return try map.values().map { try encodeValueOrContainer($0) }
      }

      Function("deepValue") { (obj: NativeLoroMap) throws -> [String: Any] in
        try encodeRegister(try obj.require().getDeepValue())
      }

      Function("ensureMergeableMap") { (obj: NativeLoroMap, key: String) throws -> NativeLoroMap in
        NativeLoroMap(try obj.require().ensureMergeableMap(key: key))
      }

      Function("free") { (obj: NativeLoroMap) in
        obj.releaseHandle()
      }
    }

    Class("NativeLoroText", NativeLoroText.self) {
      Function("insert") { (obj: NativeLoroText, pos: Int, value: String) throws in
        let text = try obj.require()
        guard let start = UInt32(exactly: pos), start <= text.lenUtf16() else {
          throw ZiegelLoroError.invalidJson("Invalid text position")
        }
        try text.insertUtf16(pos: start, s: value)
      }

      Function("delete") { (obj: NativeLoroText, pos: Int, len: Int) throws in
        let text = try obj.require()
        let count = text.lenUtf16()
        guard let start = UInt32(exactly: pos), let length = UInt32(exactly: len),
              start <= count, length <= count - start else {
          throw ZiegelLoroError.invalidJson("Invalid text range")
        }
        try text.deleteUtf16(pos: start, len: length)
      }

      Function("update") { (obj: NativeLoroText, value: String) throws in
        try obj.require().update(
          s: value,
          options: UpdateOptions(timeoutMs: nil, useRefinedDiff: true)
        )
      }

      Function("toStringValue") { (obj: NativeLoroText) throws -> String in
        try obj.require().toString()
      }

      Function("length") { (obj: NativeLoroText) throws -> Int in
        Int(try obj.require().lenUtf16())
      }

      Function("free") { (obj: NativeLoroText) in
        obj.releaseHandle()
      }
    }

    Class("NativeLoroTree", NativeLoroTree.self) {
      Function("createNode") { (obj: NativeLoroTree, parent: String?) throws -> String in
        let tid = try obj.require().create(parent: try parseTreeParent(parent))
        return formatTreeId(tid)
      }

      Function("move") { (obj: NativeLoroTree, target: String, parent: String?) throws in
        try obj.require().mov(target: try parseTreeId(target), parent: try parseTreeParent(parent))
      }

      Function("delete") { (obj: NativeLoroTree, target: String) throws in
        try obj.require().delete(target: try parseTreeId(target))
      }

      Function("roots") { (obj: NativeLoroTree) throws -> [String] in
        try obj.require().roots().map(formatTreeId)
      }

      Function("children") { (obj: NativeLoroTree, parent: String) throws -> [String] in
        let list = try obj.require().children(parent: .node(id: try parseTreeId(parent))) ?? []
        return list.map(formatTreeId)
      }

      Function("getMeta") { (obj: NativeLoroTree, id: String) throws -> NativeLoroMap in
        NativeLoroMap(try obj.require().getMeta(target: try parseTreeId(id)))
      }

      Function("isNodeDeleted") { (obj: NativeLoroTree, id: String) throws -> Bool in
        try obj.require().isNodeDeleted(target: try parseTreeId(id))
      }

      Function("contains") { (obj: NativeLoroTree, id: String) throws -> Bool in
        try obj.require().contains(target: try parseTreeId(id))
      }

      Function("parent") { (obj: NativeLoroTree, id: String) throws -> String? in
        switch try obj.require().parent(target: try parseTreeId(id)) {
        case .node(let pid): return formatTreeId(pid)
        default: return nil
        }
      }

      Function("free") { (obj: NativeLoroTree) in
        obj.releaseHandle()
      }
    }
  }
}
