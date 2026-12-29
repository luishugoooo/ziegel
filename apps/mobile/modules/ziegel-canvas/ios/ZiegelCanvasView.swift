import ExpoModulesCore
import PencilKit
import QuartzCore
import UIKit

/// Crisp tiled paper background rendered in logical canvas coordinates.
private final class PaperBackgroundView: UIView {
  override class var layerClass: AnyClass { CATiledLayer.self }

  var paperStyle: String = "dots" {
    didSet {
      if oldValue != paperStyle {
        setNeedsDisplay()
      }
    }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    isOpaque = true
    backgroundColor = UIColor(red: 0xfb / 255.0, green: 0xf9 / 255.0, blue: 0xf5 / 255.0, alpha: 1.0)
    if let tiled = layer as? CATiledLayer {
      tiled.levelsOfDetail = 4
      tiled.levelsOfDetailBias = 3
      tiled.tileSize = CGSize(width: 512, height: 512)
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func draw(_ rect: CGRect) {
    guard let ctx = UIGraphicsGetCurrentContext() else { return }
    ctx.setFillColor(UIColor(red: 0xfb / 255.0, green: 0xf9 / 255.0, blue: 0xf5 / 255.0, alpha: 1.0).cgColor)
    ctx.fill(rect)

    guard paperStyle != "plain" else { return }
    let spacing: CGFloat = 32.0
    let guideColor = UIColor(red: 0x35 / 255.0, green: 0x2c / 255.0, blue: 0x25 / 255.0, alpha: 0.12).cgColor
    let startX = floor(rect.minX / spacing) * spacing
    let startY = floor(rect.minY / spacing) * spacing

    if paperStyle == "dots" {
      ctx.setFillColor(guideColor)
      var y = startY
      while y <= rect.maxY {
        var x = startX
        while x <= rect.maxX {
          ctx.fillEllipse(in: CGRect(x: x - 0.85, y: y - 0.85, width: 1.7, height: 1.7))
          x += spacing
        }
        y += spacing
      }
    } else if paperStyle == "ruled" || paperStyle == "grid" {
      ctx.setStrokeColor(guideColor)
      ctx.setLineWidth(1.0)
      ctx.beginPath()
      var y = startY
      while y <= rect.maxY {
        ctx.move(to: CGPoint(x: rect.minX, y: y))
        ctx.addLine(to: CGPoint(x: rect.maxX, y: y))
        y += spacing
      }
      if paperStyle == "grid" {
        var x = startX
        while x <= rect.maxX {
          ctx.move(to: CGPoint(x: x, y: rect.minY))
          ctx.addLine(to: CGPoint(x: x, y: rect.maxY))
          x += spacing
        }
      }
      ctx.strokePath()
    }
  }
}

/// Interactive finger-draggable highlight card placed beneath the PencilKit ink layer.
private final class HighlightCardView: UIView {
  let itemId: String
  private(set) var highlightId: String
  private let rule = UIView()
  private let quoteLabel = UILabel()
  private let metaLabel = UILabel()
  private let noteLabel = UILabel()
  private let stack = UIStackView()

  init(card: WireHighlightCard) {
    self.itemId = card.id
    self.highlightId = card.highlightId
    super.init(frame: CGRect(x: card.x, y: card.y, width: card.width, height: 84))

    backgroundColor = UIColor(red: 0xf5 / 255.0, green: 0xf0 / 255.0, blue: 0xe9 / 255.0, alpha: 0.92)
    layer.cornerRadius = 6
    layer.borderWidth = 1
    layer.borderColor = UIColor(red: 0x35 / 255.0, green: 0x2c / 255.0, blue: 0x25 / 255.0, alpha: 0.12).cgColor

    rule.translatesAutoresizingMaskIntoConstraints = false
    rule.layer.cornerRadius = 1
    addSubview(rule)

    quoteLabel.font = UIFont(name: "Georgia", size: 13) ?? UIFont.systemFont(ofSize: 13)
    quoteLabel.textColor = UIColor(red: 0x26 / 255.0, green: 0x1f / 255.0, blue: 0x1a / 255.0, alpha: 1.0)
    quoteLabel.numberOfLines = 4

    metaLabel.font = UIFont.systemFont(ofSize: 11, weight: .medium)
    metaLabel.textColor = UIColor(red: 0xba / 255.0, green: 0x4e / 255.0, blue: 0x38 / 255.0, alpha: 1.0)

    noteLabel.font = UIFont.systemFont(ofSize: 12)
    noteLabel.textColor = UIColor(red: 0x5c / 255.0, green: 0x52 / 255.0, blue: 0x49 / 255.0, alpha: 1.0)
    noteLabel.numberOfLines = 3

    stack.axis = .vertical
    stack.spacing = 4
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.addArrangedSubview(quoteLabel)
    stack.addArrangedSubview(metaLabel)
    stack.addArrangedSubview(noteLabel)
    addSubview(stack)

    NSLayoutConstraint.activate([
      rule.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
      rule.topAnchor.constraint(equalTo: topAnchor, constant: 8),
      rule.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -8),
      rule.widthAnchor.constraint(equalToConstant: 3),

      stack.leadingAnchor.constraint(equalTo: rule.trailingAnchor, constant: 8),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -10),
      stack.topAnchor.constraint(equalTo: topAnchor, constant: 8),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -8),
    ])

    apply(card)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func apply(_ card: WireHighlightCard) {
    highlightId = card.highlightId
    rule.backgroundColor = Self.highlightColor(card.color)
    quoteLabel.text = card.quote.isEmpty ? "Highlight" : "\u{201C}\(card.quote)\u{201D}"
    metaLabel.text = card.citation
    metaLabel.isHidden = card.citation.isEmpty
    let trimmed = card.annotation?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    noteLabel.text = trimmed
    noteLabel.isHidden = trimmed.isEmpty

    let targetWidth = CGFloat(card.width)
    let fitting = systemLayoutSizeFitting(
      CGSize(width: targetWidth, height: UIView.layoutFittingCompressedSize.height),
      withHorizontalFittingPriority: .required,
      verticalFittingPriority: .fittingSizeLevel
    )
    frame = CGRect(x: card.x, y: card.y, width: targetWidth, height: max(56, ceil(fitting.height)))
  }

  private static func highlightColor(_ name: String) -> UIColor {
    switch name {
    case "ziegel": return UIColor(red: 0xba / 255.0, green: 0x4e / 255.0, blue: 0x38 / 255.0, alpha: 1)
    case "sage": return UIColor(red: 0x58 / 255.0, green: 0x82 / 255.0, blue: 0x4c / 255.0, alpha: 1)
    case "slate": return UIColor(red: 0x47 / 255.0, green: 0x70 / 255.0, blue: 0x99 / 255.0, alpha: 1)
    default: return UIColor(red: 0xc8 / 255.0, green: 0x8c / 255.0, blue: 0x1e / 255.0, alpha: 1)
    }
  }
}

/// Native iPadOS 27+ PencilKit canvas ExpoView with continuous vertical paper and
/// curated native `PKToolPicker`.
public final class ZiegelCanvasView: ExpoView {
  let onReady = EventDispatcher()
  let onLocalOps = EventDispatcher()
  let onHistoryChange = EventDispatcher()
  let onItemAction = EventDispatcher()
  let onError = EventDispatcher()

  private var impl: AnyObject?

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    overrideUserInterfaceStyle = .light
    backgroundColor = UIColor(red: 0xfb / 255.0, green: 0xf9 / 255.0, blue: 0xf5 / 255.0, alpha: 1.0)

    if #available(iOS 27.0, *) {
      let host = CanvasHostController(parent: self)
      impl = host
    }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.layout(in: bounds)
    }
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.handleWindowChange(attached: window != nil)
    }
    if window != nil {
      DispatchQueue.main.async { [weak self] in
        guard let self, self.window != nil else { return }
        self.onReady(["ready": true])
      }
    }
  }

  func setSession(docId: String, sessionId: String, writable: Bool, pickerVisible: Bool) {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.setSession(docId: docId, sessionId: sessionId, writable: writable, pickerVisible: pickerVisible)
    }
  }

  func loadSnapshot(json: String, clearUndo: Bool) {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.loadSnapshot(json: json, clearUndo: clearUndo)
    }
  }

  func applyRemoteOps(json: String) {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.applyRemoteOps(json: json)
    }
  }

  func setWidth(_ width: Double) {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.setWidth(width)
    }
  }

  func setPaper(_ paper: String) {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.setPaper(paper)
    }
  }

  func setCards(json: String) {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.setCards(json: json)
    }
  }

  func acknowledge(_ revision: Int) {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.acknowledge(revision)
    }
  }

  func finishSession() -> [[String: Any]] {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      return host.finishSession()
    }
    return []
  }

  func performUndo() {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.replay(redo: false)
    }
  }

  func performRedo() {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.replay(redo: true)
    }
  }
}

@available(iOS 27.0, *)
@MainActor
private final class CanvasHostController: NSObject, PKCanvasViewDelegate, UIGestureRecognizerDelegate {
  private weak var parent: ZiegelCanvasView?
  private let scrollView = UIScrollView()
  private let contentContainer = UIView()
  private let paperView = PaperBackgroundView()
  private let cardsView = UIView()
  private let canvasView = PKCanvasView()
  private var toolPicker: PKToolPicker?
  private let reconciler = StrokeReconciler()
  private var pendingEvents: [[String: Any]] = []
  private var fitScale: CGFloat?
  private var ready = false
  private weak var draggedCard: HighlightCardView?
  private var dragOrigin = CGPoint.zero
  private lazy var cardPan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))

  private var docId = ""
  private var sessionId = ""
  private var revision = 0
  private var writable = false
  private var pickerVisible = false
  private var logicalWidth: CGFloat = 1024
  private var logicalHeight: CGFloat = 2048
  private var isUpdatingContentSize = false
  private var isApplyingProgrammaticDrawing = false
  private var isUserDrawing = false
  private var pendingRemoteOps: [[WireCanvasOp]] = []
  private var pendingSnapshot: (json: String, clearUndo: Bool)?
  private var cardViews: [String: HighlightCardView] = [:]

  init(parent: ZiegelCanvasView) {
    self.parent = parent
    super.init()

    parent.isUserInteractionEnabled = true
    parent.isMultipleTouchEnabled = true

    scrollView.delegate = self
    scrollView.backgroundColor = UIColor(red: 0xfb / 255.0, green: 0xf9 / 255.0, blue: 0xf5 / 255.0, alpha: 1.0)
    scrollView.minimumZoomScale = 0.5
    scrollView.maximumZoomScale = 4.0
    scrollView.bouncesZoom = true
    scrollView.alwaysBounceVertical = true
    scrollView.contentInsetAdjustmentBehavior = .never
    scrollView.delaysContentTouches = false
    scrollView.canCancelContentTouches = false
    scrollView.panGestureRecognizer.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]

    let initialBounds = CGRect(x: 0, y: 0, width: logicalWidth, height: logicalHeight)
    contentContainer.frame = initialBounds
    contentContainer.backgroundColor = .clear
    contentContainer.isMultipleTouchEnabled = true

    paperView.frame = initialBounds
    cardsView.frame = initialBounds
    cardsView.backgroundColor = .clear
    cardsView.isUserInteractionEnabled = false

    canvasView.delegate = self
    canvasView.frame = initialBounds
    canvasView.overrideUserInterfaceStyle = .light
    canvasView.isOpaque = false
    canvasView.backgroundColor = .clear
    canvasView.isScrollEnabled = false
    canvasView.minimumZoomScale = 1.0
    canvasView.maximumZoomScale = 1.0
    canvasView.contentInsetAdjustmentBehavior = .never
    canvasView.contentSize = initialBounds.size
    canvasView.drawingPolicy = .default
    canvasView.isMultipleTouchEnabled = true
    canvasView.isDrawingEnabled = false

    contentContainer.addSubview(paperView)
    contentContainer.addSubview(cardsView)
    contentContainer.addSubview(canvasView)
    scrollView.addSubview(contentContainer)
    scrollView.contentSize = initialBounds.size

    let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
    cardPan.maximumNumberOfTouches = 1
    for gesture in [tap as UIGestureRecognizer, cardPan] {
      gesture.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
      gesture.delegate = self
      scrollView.addGestureRecognizer(gesture)
    }
    scrollView.panGestureRecognizer.require(toFail: cardPan)
    scrollView.panGestureRecognizer.require(toFail: canvasView.drawingGestureRecognizer)
    parent.addSubview(scrollView)

    configureToolPicker()
  }

  private func configureToolPicker() {
    let defaultInk = UIColor(red: 0x26 / 255.0, green: 0x1f / 255.0, blue: 0x1a / 255.0, alpha: 1.0)
    let defaultAmber = UIColor(red: 0xc8 / 255.0, green: 0x8c / 255.0, blue: 0x1e / 255.0, alpha: 1.0)
    let items: [PKToolPickerItem] = [
      PKToolPickerInkingItem(type: .pen, color: defaultInk, width: 4.0),
      PKToolPickerInkingItem(type: .monoline, color: defaultInk, width: 3.5),
      PKToolPickerInkingItem(type: .fountainPen, color: defaultInk, width: 5.0),
      PKToolPickerInkingItem(type: .marker, color: defaultAmber, width: 22.0),
      PKToolPickerEraserItem(type: .vector),
      PKToolPickerLassoItem(),
      PKToolPickerRulerItem(),
    ]
    let picker = PKToolPicker(toolItems: items)
    picker.colorUserInterfaceStyle = .light
    picker.selectedToolItem = items[0]
    picker.addObserver(canvasView)
    toolPicker = picker
    canvasView.tool = PKInkingTool(.pen, color: defaultInk, width: 4.0)
  }

  func layout(in bounds: CGRect) {
    guard bounds.width > 0, bounds.height > 0, logicalWidth > 0 else { return }
    scrollView.frame = bounds
    let fit = max(0.25, min(4.0, bounds.width / logicalWidth))
    let currentScale = scrollView.zoomScale
    let wasFitted = fitScale.map { abs(currentScale - $0) < 0.001 } ?? true
    let top = (currentScale.isFinite && currentScale > 0) ? (scrollView.contentOffset.y / currentScale) : 0
    scrollView.minimumZoomScale = min(0.5, fit)
    if wasFitted {
      scrollView.zoomScale = fit
      scrollView.contentOffset = CGPoint(x: 0, y: max(0, top * fit))
    }
    fitScale = fit
    centerContentHorizontally()
    ensureVerticalGrowth(extraLogicalY: 0)
  }

  func handleWindowChange(attached: Bool) {
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      if attached && self.ready && self.writable && self.pickerVisible {
        self.canvasView.isDrawingEnabled = true
        self.toolPicker?.setVisible(true, forFirstResponder: self.canvasView)
        self.canvasView.becomeFirstResponder()
      } else {
        self.toolPicker?.setVisible(false, forFirstResponder: self.canvasView)
        self.canvasView.resignFirstResponder()
      }
    }
  }

  func setSession(docId: String, sessionId: String, writable: Bool, pickerVisible: Bool) {
    self.docId = docId
    self.sessionId = sessionId
    self.writable = writable
    self.pickerVisible = pickerVisible
    canvasView.isDrawingEnabled = ready && writable && pickerVisible
    cardPan.isEnabled = writable && pickerVisible
    handleWindowChange(attached: parent?.window != nil)
  }

  func setWidth(_ width: Double) {
    guard width >= 128, width <= 16384 else { return }
    let nextWidth = CGFloat(width)
    if nextWidth != logicalWidth {
      logicalWidth = nextWidth
      resizeLogicalContent()
    }
    if let parent { layout(in: parent.bounds) }
  }

  func setPaper(_ paper: String) {
    paperView.paperStyle = paper
  }

  func loadSnapshot(json: String, clearUndo: Bool) {
    if isUserDrawing {
      pendingSnapshot = (json, clearUndo)
      pendingRemoteOps.removeAll()
      return
    }
    guard let data = json.data(using: .utf8),
          let file = try? JSONDecoder().decode(WireCanvasFile.self, from: data) else {
      reportError("Failed to decode canvas snapshot.")
      return
    }
    setWidth(file.width)
    paperView.paperStyle = file.paper
    applyDrawing(reconciler.load(strokes: file.strokes, clearUndo: clearUndo))
    ready = true
    canvasView.isDrawingEnabled = writable && pickerVisible
    handleWindowChange(attached: parent?.window != nil)
    emitHistory()
  }

  func applyRemoteOps(json: String) {
    guard let data = json.data(using: .utf8),
          let ops = try? JSONDecoder().decode([WireCanvasOp].self, from: data) else {
      reportError("Failed to decode canvas changes.")
      return
    }
    pendingRemoteOps.append(ops)
    if !isUserDrawing {
      captureDrawing()
      flushPendingRemoteIfIdle()
    }
  }

  func setCards(json: String) {
    guard let data = json.data(using: .utf8),
          let cards = try? JSONDecoder().decode([WireHighlightCard].self, from: data) else {
      reportError("Failed to decode canvas cards.")
      return
    }
    let nextIds = Set(cards.map { $0.id })
    for (id, view) in cardViews where !nextIds.contains(id) {
      view.removeFromSuperview()
      cardViews.removeValue(forKey: id)
    }
    for card in cards {
      if let view = cardViews[card.id] {
        if view !== draggedCard { view.apply(card) }
        cardsView.bringSubviewToFront(view)
      } else {
        let view = HighlightCardView(card: card)
        cardsView.addSubview(view)
        cardViews[card.id] = view
      }
    }
    ensureVerticalGrowth(extraLogicalY: 0)
  }

  private func card(at point: CGPoint) -> HighlightCardView? {
    cardsView.subviews.reversed().compactMap { $0 as? HighlightCardView }
      .first { $0.frame.contains(point) }
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    if gestureRecognizer === cardPan && !writable { return false }
    return card(at: touch.location(in: cardsView)) != nil
  }

  @objc private func handleTap(_ tap: UITapGestureRecognizer) {
    guard let view = card(at: tap.location(in: cardsView)) else { return }
    parent?.onItemAction([
      "docId": docId, "sessionId": sessionId,
      "kind": "jump-highlight", "highlightId": view.highlightId,
    ])
  }

  @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
    if pan.state == .began {
      let point = pan.location(in: cardsView)
      let delta = pan.translation(in: cardsView)
      guard let view = card(at: CGPoint(x: point.x - delta.x, y: point.y - delta.y)) else { return }
      draggedCard = view
      dragOrigin = view.frame.origin
    }
    guard let view = draggedCard else { return }
    switch pan.state {
    case .began, .changed, .ended:
      let delta = pan.translation(in: cardsView)
      let x = max(0, min(logicalWidth - view.frame.width, dragOrigin.x + delta.x))
      view.frame.origin = CGPoint(x: x, y: max(0, dragOrigin.y + delta.y))
      if pan.state == .ended {
        draggedCard = nil
        guard writable else { return }
        let placement = ["x": Double(x), "y": Double(view.frame.minY), "width": Double(view.frame.width)]
        emitLocalOps([WireCanvasOp(
          kind: "move-item", id: view.itemId, stroke: nil, transform: nil, placement: placement
        )])
        ensureVerticalGrowth(extraLogicalY: view.frame.maxY)
      }
    case .cancelled, .failed:
      view.frame.origin = dragOrigin
      draggedCard = nil
    default: break
    }
  }

  func replay(redo: Bool) {
    guard ready, writable, !isUserDrawing else { return }
    let ops = reconciler.replay(redo: redo)
    if !ops.isEmpty {
      applyDrawing(reconciler.rebuildDrawing())
      emitLocalOps(ops)
    }
    emitHistory()
  }

  func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) {
    isUserDrawing = true
  }

  func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) {
    // Let PencilKit finish committing its drawing before consuming queued edits.
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      let state = self.canvasView.drawingGestureRecognizer.state
      if state == .began || state == .changed { return }
      self.isUserDrawing = false
      self.captureDrawing()
      self.flushPendingRemoteIfIdle()
    }
  }

  func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
    if !isUserDrawing { captureDrawing() }
  }

  private func captureDrawing() {
    guard ready, writable, !isApplyingProgrammaticDrawing else { return }
    let ops = reconciler.diffLocalDrawing(canvasView.drawing.strokes)
    if !ops.isEmpty {
      // A local lasso completed after these queued transforms. The local
      // operation will be committed on top of them. Tombstones still win.
      let moved = Set(ops.filter { $0.kind == "transform-stroke" }.compactMap(\.id))
      if !moved.isEmpty {
        pendingRemoteOps = pendingRemoteOps.map { batch in
          batch.filter { $0.kind != "transform-stroke" || !moved.contains($0.id ?? "") }
        }
      }
      emitLocalOps(ops)
      emitHistory()
      ensureVerticalGrowth(extraLogicalY: Self.finiteMaxY(canvasView.drawing.bounds))
    }
  }

  private static func finiteMaxY(_ rect: CGRect) -> CGFloat {
    guard !rect.isNull, !rect.isInfinite, !rect.isEmpty, rect.maxY.isFinite else { return 0 }
    return max(0, rect.maxY)
  }

  func viewForZooming(in scrollView: UIScrollView) -> UIView? {
    guard scrollView === self.scrollView else { return nil }
    return contentContainer
  }

  func scrollViewDidZoom(_ scrollView: UIScrollView) {
    guard scrollView === self.scrollView else { return }
    centerContentHorizontally()
  }

  func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
    guard scrollView === self.scrollView, scale.isFinite, scale > 0 else { return }
    let screenScale = parent?.window?.screen.scale ?? 2.0
    canvasView.contentScaleFactor = min(6.0, max(1.0, screenScale * scale))
    centerContentHorizontally()
    ensureVerticalGrowth(extraLogicalY: 0)
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard scrollView === self.scrollView else { return }
    ensureVerticalGrowth(extraLogicalY: 0)
  }

  private func centerContentHorizontally() {
    let boundsWidth = scrollView.bounds.width
    let contentWidth = scrollView.contentSize.width
    guard boundsWidth.isFinite, contentWidth.isFinite, boundsWidth > 0 else { return }
    let insetX = max(0, (boundsWidth - contentWidth) * 0.5)
    if abs(scrollView.contentInset.left - insetX) > 0.5 {
      scrollView.contentInset = UIEdgeInsets(top: 0, left: insetX, bottom: 0, right: insetX)
    }
  }

  private func resizeLogicalContent() {
    let scale = scrollView.zoomScale
    guard scale.isFinite, scale > 0, logicalWidth > 0, logicalHeight > 0 else { return }
    let logicalBounds = CGRect(x: 0, y: 0, width: logicalWidth, height: logicalHeight)
    contentContainer.bounds = logicalBounds
    contentContainer.center = CGPoint(x: logicalWidth * scale * 0.5, y: logicalHeight * scale * 0.5)
    paperView.frame = logicalBounds
    cardsView.frame = logicalBounds
    canvasView.frame = logicalBounds
    canvasView.contentSize = logicalBounds.size
    scrollView.contentSize = CGSize(width: logicalWidth * scale, height: logicalHeight * scale)
    centerContentHorizontally()
  }

  private func applyDrawing(_ drawing: PKDrawing) {
    isApplyingProgrammaticDrawing = true
    canvasView.drawing = drawing
    isApplyingProgrammaticDrawing = false
    ensureVerticalGrowth(extraLogicalY: Self.finiteMaxY(drawing.bounds))
  }

  private func flushPendingRemoteIfIdle() {
    guard !isUserDrawing else { return }
    if let snap = pendingSnapshot {
      pendingSnapshot = nil
      loadSnapshot(json: snap.json, clearUndo: snap.clearUndo)
    }
    if !pendingRemoteOps.isEmpty {
      let ops = pendingRemoteOps.flatMap { $0 }
      pendingRemoteOps.removeAll()
      if let drawing = reconciler.applyRemoteOps(ops) { applyDrawing(drawing) }
      emitHistory()
    }
  }

  private func ensureVerticalGrowth(extraLogicalY: CGFloat) {
    guard !isUpdatingContentSize else { return }
    let scale = scrollView.zoomScale
    guard scale.isFinite, scale > 0, scrollView.bounds.height > 0 else { return }
    let safeExtraY = extraLogicalY.isFinite ? max(0, extraLogicalY) : 0
    let visibleBottom = max(0, (scrollView.contentOffset.y + scrollView.bounds.height) / scale)
    let viewportHeight = max(512, scrollView.bounds.height / scale)
    let cardBottom = cardViews.values
      .map { Self.finiteMaxY($0.frame) }
      .max() ?? 0
    let threshold = max(safeExtraY, cardBottom, visibleBottom) + viewportHeight
    guard threshold.isFinite else { return }
    let required = min(262_144, max(logicalHeight, ceil(threshold / 1024) * 1024))
    if required > logicalHeight || contentContainer.bounds.width != logicalWidth {
      isUpdatingContentSize = true
      logicalHeight = required
      resizeLogicalContent()
      isUpdatingContentSize = false
    }
  }

  func acknowledge(_ revision: Int) {
    pendingEvents.removeAll { ($0["revision"] as? Int ?? 0) <= revision }
  }

  func finishSession() -> [[String: Any]] {
    captureDrawing()
    ready = false
    canvasView.isDrawingEnabled = false
    handleWindowChange(attached: false)
    return pendingEvents
  }

  private func emitLocalOps(_ ops: [WireCanvasOp]) {
    guard let data = try? JSONEncoder().encode(ops),
          let json = String(data: data, encoding: .utf8) else {
      reportError("Failed to encode canvas changes.")
      return
    }
    revision += 1
    let event: [String: Any] = [
      "docId": docId, "sessionId": sessionId, "revision": revision,
      "opId": UUID().uuidString.lowercased(), "opsJson": json,
    ]
    pendingEvents.append(event)
    parent?.onLocalOps(event)
  }

  private func emitHistory() {
    parent?.onHistoryChange([
      "docId": docId, "sessionId": sessionId,
      "canUndo": reconciler.canUndo, "canRedo": reconciler.canRedo,
    ])
  }

  private func reportError(_ message: String) {
    parent?.onError(["docId": docId, "sessionId": sessionId, "message": message])
  }
}
