import ExpoModulesCore
import PencilKit
import UIKit

private enum CardResizeEdge {
  case left
  case right
}

/// A fixed viewport, so extending the document can never stretch previously drawn guides.
private final class PaperBackgroundView: UIView {
  var paperStyle = "dots" {
    didSet { if oldValue != paperStyle { setNeedsDisplay() } }
  }
  private var origin = CGPoint.zero
  private var zoom: CGFloat = 1
  private var paperSize = CGSize.zero

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    contentMode = .redraw
    isOpaque = true
    backgroundColor = UIColor(red: 0xfb / 255.0, green: 0xf9 / 255.0, blue: 0xf5 / 255.0, alpha: 1.0)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  func update(origin: CGPoint, zoom: CGFloat, size: CGSize) {
    guard origin.x.isFinite, origin.y.isFinite, zoom.isFinite, zoom > 0 else { return }
    guard self.origin != origin || self.zoom != zoom || paperSize != size else { return }
    self.origin = origin
    self.zoom = zoom
    paperSize = size
    setNeedsDisplay()
  }

  override func draw(_ rect: CGRect) {
    guard let ctx = UIGraphicsGetCurrentContext() else { return }
    backgroundColor?.setFill()
    ctx.fill(rect)
    guard paperStyle != "plain" else { return }
    let paper = CGRect(origin: origin, size: CGSize(
      width: paperSize.width * zoom, height: paperSize.height * zoom
    ))
    let visible = paper.intersection(rect)
    guard !visible.isNull, !visible.isEmpty else { return }
    ctx.clip(to: visible)
    let spacing = 32 * zoom
    let guide = UIColor(red: 0x35 / 255.0, green: 0x2c / 255.0, blue: 0x25 / 255.0, alpha: 0.12).cgColor
    let startX = origin.x + floor((visible.minX - origin.x) / spacing) * spacing
    let startY = origin.y + floor((visible.minY - origin.y) / spacing) * spacing
    if paperStyle == "dots" {
      ctx.setFillColor(guide)
      let radius = 0.85 * zoom
      for y in stride(from: startY, through: visible.maxY + radius, by: spacing) {
        for x in stride(from: startX, through: visible.maxX + radius, by: spacing) {
          ctx.fillEllipse(in: CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2))
        }
      }
    } else {
      ctx.setStrokeColor(guide)
      ctx.setLineWidth(zoom)
      ctx.beginPath()
      for y in stride(from: startY, through: visible.maxY + zoom, by: spacing) {
        ctx.move(to: CGPoint(x: visible.minX, y: y))
        ctx.addLine(to: CGPoint(x: visible.maxX, y: y))
      }
      if paperStyle == "grid" {
        for x in stride(from: startX, through: visible.maxX + zoom, by: spacing) {
          ctx.move(to: CGPoint(x: x, y: visible.minY))
          ctx.addLine(to: CGPoint(x: x, y: visible.maxY))
        }
      }
      ctx.strokePath()
    }
  }
}

/// Interactive embedded highlight card placed beneath the PencilKit ink layer.
private final class HighlightCardView: UIView {
  static let minWidth: CGFloat = 180
  static let maxWidth: CGFloat = 860

  let itemId: String
  private(set) var card: WireHighlightCard
  var highlightId: String { card.highlightId }
  var isLifted = false {
    didSet {
      guard oldValue != isLifted else { return }
      layer.shadowColor = UIColor(red: 0x35 / 255.0, green: 0x2c / 255.0, blue: 0x25 / 255.0, alpha: 1).cgColor
      layer.shadowOpacity = isLifted ? 0.18 : 0
      layer.shadowRadius = isLifted ? 10 : 0
      layer.shadowOffset = isLifted ? CGSize(width: 0, height: 4) : .zero
    }
  }

  private let rule = UIView()
  private let quoteLabel = UILabel()
  private let metaLabel = UILabel()
  private let noteLabel = UILabel()
  private let stack = UIStackView()

  init(card: WireHighlightCard) {
    self.itemId = card.id
    self.card = card
    super.init(frame: CGRect(x: card.x, y: card.y, width: card.width, height: 84))

    layer.cornerRadius = 6
    layer.borderWidth = 1

    rule.translatesAutoresizingMaskIntoConstraints = false
    rule.layer.cornerRadius = 1.5
    addSubview(rule)

    quoteLabel.numberOfLines = 6
    quoteLabel.lineBreakMode = .byTruncatingTail

    metaLabel.font = UIFont.systemFont(ofSize: 11, weight: .medium)
    metaLabel.textColor = UIColor(red: 0xa7 / 255.0, green: 0x44 / 255.0, blue: 0x30 / 255.0, alpha: 1.0)
    metaLabel.numberOfLines = 1
    metaLabel.lineBreakMode = .byTruncatingTail

    noteLabel.font = UIFont.systemFont(ofSize: 12)
    noteLabel.textColor = UIColor(red: 0x5c / 255.0, green: 0x52 / 255.0, blue: 0x49 / 255.0, alpha: 1.0)
    noteLabel.numberOfLines = 4
    noteLabel.lineBreakMode = .byTruncatingTail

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

      stack.leadingAnchor.constraint(equalTo: rule.trailingAnchor, constant: 9),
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

  func apply(_ card: WireHighlightCard, preserveGeometry: Bool = false) {
    self.card = card
    let isMissing = card.missing == true
    backgroundColor = isMissing
      ? UIColor(red: 0xf7 / 255.0, green: 0xf3 / 255.0, blue: 0xec / 255.0, alpha: 0.92)
      : UIColor(red: 0xf5 / 255.0, green: 0xf0 / 255.0, blue: 0xe9 / 255.0, alpha: 0.95)
    layer.borderColor = isMissing
      ? UIColor(red: 0x70 / 255.0, green: 0x65 / 255.0, blue: 0x5d / 255.0, alpha: 0.22).cgColor
      : UIColor(red: 0x35 / 255.0, green: 0x2c / 255.0, blue: 0x25 / 255.0, alpha: 0.14).cgColor

    rule.backgroundColor = isMissing
      ? UIColor(red: 0x9e / 255.0, green: 0x95 / 255.0, blue: 0x8b / 255.0, alpha: 1.0)
      : Self.highlightColor(card.color)

    let trimmedQuote = card.quote.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedNote = card.annotation?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

    if isMissing {
      quoteLabel.font = UIFont.italicSystemFont(ofSize: 13)
      quoteLabel.textColor = UIColor(red: 0x70 / 255.0, green: 0x65 / 255.0, blue: 0x5d / 255.0, alpha: 1.0)
      quoteLabel.text = "Highlight unavailable"
      quoteLabel.isHidden = false
    } else if !trimmedQuote.isEmpty {
      quoteLabel.font = UIFont(name: "Georgia", size: 13) ?? UIFont.systemFont(ofSize: 13)
      quoteLabel.textColor = UIColor(red: 0x26 / 255.0, green: 0x1f / 255.0, blue: 0x1a / 255.0, alpha: 1.0)
      quoteLabel.text = "\u{201C}\(trimmedQuote)\u{201D}"
      quoteLabel.isHidden = false
    } else if !trimmedNote.isEmpty {
      quoteLabel.text = nil
      quoteLabel.isHidden = true
    } else {
      quoteLabel.font = UIFont(name: "Georgia", size: 13) ?? UIFont.systemFont(ofSize: 13)
      quoteLabel.textColor = UIColor(red: 0x26 / 255.0, green: 0x1f / 255.0, blue: 0x1a / 255.0, alpha: 1.0)
      quoteLabel.text = "Highlight"
      quoteLabel.isHidden = false
    }

    let trimmedCitation = card.citation.trimmingCharacters(in: .whitespacesAndNewlines)
    metaLabel.text = trimmedCitation
    metaLabel.isHidden = trimmedCitation.isEmpty

    noteLabel.text = trimmedNote
    noteLabel.isHidden = trimmedNote.isEmpty

    if preserveGeometry {
      resizeLayout(x: frame.minX, y: frame.minY, width: frame.width)
    } else {
      resizeLayout(x: CGFloat(card.x), y: CGFloat(card.y), width: CGFloat(card.width))
    }
  }

  @discardableResult
  func resizeLayout(x: CGFloat, y: CGFloat, width: CGFloat) -> CGRect {
    let targetWidth = max(64, width)
    let textWidth = max(40, targetWidth - 30)
    quoteLabel.preferredMaxLayoutWidth = textWidth
    metaLabel.preferredMaxLayoutWidth = textWidth
    noteLabel.preferredMaxLayoutWidth = textWidth
    let fitting = systemLayoutSizeFitting(
      CGSize(width: targetWidth, height: UIView.layoutFittingCompressedSize.height),
      withHorizontalFittingPriority: .required,
      verticalFittingPriority: .fittingSizeLevel
    )
    let next = CGRect(x: x, y: y, width: targetWidth, height: max(48, ceil(fitting.height)))
    frame = next
    return next
  }

  func setRenderScale(_ targetScale: CGFloat) {
    let clamped = min(6.0, max(1.0, targetScale))
    applyScale(clamped, to: self)
  }

  private func applyScale(_ scale: CGFloat, to view: UIView) {
    if abs(view.contentScaleFactor - scale) > 0.05 {
      view.contentScaleFactor = scale
      view.layer.contentsScale = scale
      view.setNeedsDisplay()
    }
    for child in view.subviews {
      applyScale(scale, to: child)
    }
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

/// Generous screen-space touch target with a quiet terracotta-bordered pill knob.
private final class ResizeHandleView: UIView {
  let edge: CardResizeEdge
  private let pill = UIView()

  init(edge: CardResizeEdge) {
    self.edge = edge
    super.init(frame: CGRect(x: 0, y: 0, width: 32, height: 44))
    backgroundColor = .clear
    isUserInteractionEnabled = true

    pill.isUserInteractionEnabled = false
    pill.backgroundColor = UIColor(red: 0xfe / 255.0, green: 0xfd / 255.0, blue: 0xfb / 255.0, alpha: 1.0)
    pill.layer.cornerRadius = 3
    pill.layer.borderWidth = 1.5
    pill.layer.borderColor = UIColor(red: 0xba / 255.0, green: 0x4e / 255.0, blue: 0x38 / 255.0, alpha: 1.0).cgColor
    pill.layer.shadowColor = UIColor(red: 0x35 / 255.0, green: 0x2c / 255.0, blue: 0x25 / 255.0, alpha: 1.0).cgColor
    pill.layer.shadowOpacity = 0.16
    pill.layer.shadowRadius = 3
    pill.layer.shadowOffset = CGSize(width: 0, height: 1)
    pill.frame = CGRect(x: (32 - 6) * 0.5, y: (44 - 24) * 0.5, width: 6, height: 24)
    addSubview(pill)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }
}

/// Screen-space selection chrome above `PKCanvasView`:
/// crisp terracotta ring, left/right resize handles, and floating contextual action bar.
/// Passes all other touches straight through to `PKCanvasView`.
private final class CardSelectionOverlayView: UIView {
  var onOpenSource: (() -> Void)?
  var onDeleteItem: (() -> Void)?

  let leftHandle = ResizeHandleView(edge: .left)
  let rightHandle = ResizeHandleView(edge: .right)

  private let ringView = UIView()
  private let actionBar = UIView()
  private let actionStack = UIStackView()
  private let openButton = UIButton(type: .system)
  private let missingLabel = UILabel()
  private let dividerView = UIView()
  private let deleteButton = UIButton(type: .system)

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isHidden = true

    ringView.isUserInteractionEnabled = false
    ringView.backgroundColor = .clear
    ringView.layer.cornerRadius = 7
    ringView.layer.borderWidth = 1.75
    ringView.layer.borderColor = UIColor(red: 0xba / 255.0, green: 0x4e / 255.0, blue: 0x38 / 255.0, alpha: 0.92).cgColor
    addSubview(ringView)

    addSubview(leftHandle)
    addSubview(rightHandle)

    actionBar.backgroundColor = UIColor(red: 0xfe / 255.0, green: 0xfd / 255.0, blue: 0xfb / 255.0, alpha: 0.98)
    actionBar.layer.cornerRadius = 8
    actionBar.layer.borderWidth = 1
    actionBar.layer.borderColor = UIColor(red: 0xdf / 255.0, green: 0xd7 / 255.0, blue: 0xcc / 255.0, alpha: 1.0).cgColor
    actionBar.layer.shadowColor = UIColor(red: 0x35 / 255.0, green: 0x2c / 255.0, blue: 0x25 / 255.0, alpha: 1.0).cgColor
    actionBar.layer.shadowOpacity = 0.14
    actionBar.layer.shadowRadius = 10
    actionBar.layer.shadowOffset = CGSize(width: 0, height: 3)
    addSubview(actionBar)

    let symbolConfig = UIImage.SymbolConfiguration(pointSize: 12.5, weight: .medium)
    let actionFont = UIFont.systemFont(ofSize: 12.5, weight: .medium)
    let fontTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var out = incoming
      out.font = actionFont
      return out
    }

    var openConfig = UIButton.Configuration.plain()
    openConfig.image = UIImage(systemName: "arrow.up.right.square", withConfiguration: symbolConfig)
    openConfig.imagePadding = 5
    openConfig.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 10, bottom: 6, trailing: 10)
    openConfig.baseForegroundColor = UIColor(red: 0xa7 / 255.0, green: 0x44 / 255.0, blue: 0x30 / 255.0, alpha: 1.0)
    openConfig.titleTextAttributesTransformer = fontTransformer
    openButton.configuration = openConfig
    openButton.addTarget(self, action: #selector(handleOpen), for: .touchUpInside)

    missingLabel.font = UIFont.systemFont(ofSize: 12, weight: .regular)
    missingLabel.textColor = UIColor(red: 0x70 / 255.0, green: 0x65 / 255.0, blue: 0x5d / 255.0, alpha: 1.0)
    missingLabel.text = "  Source unavailable  "
    missingLabel.setContentHuggingPriority(.required, for: .horizontal)

    dividerView.backgroundColor = UIColor(red: 0xdf / 255.0, green: 0xd7 / 255.0, blue: 0xcc / 255.0, alpha: 1.0)
    dividerView.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      dividerView.widthAnchor.constraint(equalToConstant: 1),
      dividerView.heightAnchor.constraint(equalToConstant: 18),
    ])

    var deleteConfig = UIButton.Configuration.plain()
    deleteConfig.image = UIImage(systemName: "trash", withConfiguration: symbolConfig)
    deleteConfig.title = "Remove"
    deleteConfig.imagePadding = 5
    deleteConfig.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 10, bottom: 6, trailing: 10)
    deleteConfig.baseForegroundColor = UIColor(red: 0xc0 / 255.0, green: 0x37 / 255.0, blue: 0x28 / 255.0, alpha: 1.0)
    deleteConfig.titleTextAttributesTransformer = fontTransformer
    deleteButton.configuration = deleteConfig
    deleteButton.addTarget(self, action: #selector(handleDelete), for: .touchUpInside)

    actionStack.axis = .horizontal
    actionStack.alignment = .center
    actionStack.spacing = 2
    actionStack.translatesAutoresizingMaskIntoConstraints = false
    actionStack.isLayoutMarginsRelativeArrangement = true
    actionStack.layoutMargins = UIEdgeInsets(top: 2, left: 4, bottom: 2, right: 4)
    actionStack.addArrangedSubview(openButton)
    actionStack.addArrangedSubview(missingLabel)
    actionStack.addArrangedSubview(dividerView)
    actionStack.addArrangedSubview(deleteButton)
    actionBar.addSubview(actionStack)

    NSLayoutConstraint.activate([
      actionStack.leadingAnchor.constraint(equalTo: actionBar.leadingAnchor),
      actionStack.trailingAnchor.constraint(equalTo: actionBar.trailingAnchor),
      actionStack.topAnchor.constraint(equalTo: actionBar.topAnchor),
      actionStack.bottomAnchor.constraint(equalTo: actionBar.bottomAnchor),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !isHidden, alpha > 0.01 else { return nil }
    if !actionBar.isHidden, actionBar.frame.contains(point) {
      return actionBar.hitTest(convert(point, to: actionBar), with: event) ?? actionBar
    }
    if !leftHandle.isHidden, leftHandle.frame.contains(point) {
      return leftHandle
    }
    if !rightHandle.isHidden, rightHandle.frame.contains(point) {
      return rightHandle
    }
    return nil
  }

  func hide() {
    isHidden = true
  }

  func update(
    cardScreenRect: CGRect,
    viewportBounds: CGRect,
    card: WireHighlightCard,
    writable: Bool,
    interacting: Bool
  ) {
    guard viewportBounds.width > 0, viewportBounds.height > 0,
          cardScreenRect.width.isFinite, cardScreenRect.height.isFinite else {
      isHidden = true
      return
    }

    isHidden = false
    ringView.frame = cardScreenRect.insetBy(dx: -1, dy: -1)

    let showHandles = writable && cardScreenRect.width >= 48 && cardScreenRect.height >= 28
    leftHandle.isHidden = !showHandles
    rightHandle.isHidden = !showHandles
    if showHandles {
      leftHandle.center = CGPoint(x: cardScreenRect.minX, y: cardScreenRect.midY)
      rightHandle.center = CGPoint(x: cardScreenRect.maxX, y: cardScreenRect.midY)
    }

    let visible = cardScreenRect.intersects(viewportBounds)
    actionBar.isHidden = interacting || !visible
    guard !actionBar.isHidden else { return }

    let isMissing = card.missing == true
    openButton.isHidden = isMissing
    missingLabel.isHidden = !isMissing
    deleteButton.isHidden = !writable
    dividerView.isHidden = !writable

    if !isMissing {
      let page = card.pageLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let openTitle = (!page.isEmpty && page.count <= 14) ? "Open \(page)" : "Open source"
      var cfg = openButton.configuration ?? .plain()
      cfg.title = openTitle
      openButton.configuration = cfg
    }

    actionBar.layoutIfNeeded()
    let barSize = actionBar.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    let width = max(80, ceil(barSize.width))
    let height = max(36, ceil(barSize.height))
    let padX: CGFloat = 10
    let padY: CGFloat = 8
    let gap: CGFloat = 10

    let idealX = cardScreenRect.midX - width * 0.5
    let clampedX = min(max(padX, viewportBounds.width - width - padX), max(padX, idealX))

    let aboveY = cardScreenRect.minY - height - gap
    let belowY = cardScreenRect.maxY + gap
    let y: CGFloat
    if aboveY >= padY {
      y = aboveY
    } else if belowY + height <= viewportBounds.height - padY {
      y = belowY
    } else {
      y = min(max(padY, viewportBounds.height - height - padY), max(padY, aboveY))
    }
    actionBar.frame = CGRect(x: clampedX, y: y, width: width, height: height)
  }

  @objc private func handleOpen() {
    onOpenSource?()
  }

  @objc private func handleDelete() {
    onDeleteItem?()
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

  func getViewport() -> [String: Double] {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      return host.getViewport()
    }
    return ["minX": 0, "minY": 0, "maxX": 1024, "maxY": 1024, "zoom": 1]
  }

  func revealHighlight(_ highlightId: String) {
    if #available(iOS 27.0, *), let host = impl as? CanvasHostController {
      host.revealHighlight(highlightId)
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
  private let paperView = PaperBackgroundView()
  private let cardsView = UIView()
  private let canvasView = PKCanvasView()
  private let selectionOverlay = CardSelectionOverlayView()
  private var toolPicker: PKToolPicker?
  private let reconciler = StrokeReconciler()
  private var pendingEvents: [[String: Any]] = []
  private var fitScale: CGFloat?
  private var ready = false

  private var selectedItemId: String?
  private weak var draggedCard: HighlightCardView?
  private var dragOrigin = CGPoint.zero
  private var longPressStartPoint = CGPoint.zero
  private weak var resizedCard: HighlightCardView?
  private var resizeStartFrame = CGRect.zero
  private var resizeEdge: CardResizeEdge = .right

  private lazy var cardTap = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
  private lazy var cardDoubleTap = UITapGestureRecognizer(target: self, action: #selector(handleDoubleTap(_:)))
  private lazy var cardPan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
  private lazy var cardLongPress = UILongPressGestureRecognizer(target: self, action: #selector(handleLongPress(_:)))
  private lazy var leftResizePan = UIPanGestureRecognizer(target: self, action: #selector(handleLeftResize(_:)))
  private lazy var rightResizePan = UIPanGestureRecognizer(target: self, action: #selector(handleRightResize(_:)))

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
  private var cardMetadataByHighlightId: [String: WireHighlightCard] = [:]
  private var pendingRevealHighlightId: String?
  private var pendingLocalItemOps: [(revision: Int, kind: String, itemId: String)] = []

  init(parent: ZiegelCanvasView) {
    self.parent = parent
    super.init()

    parent.isUserInteractionEnabled = true
    parent.isMultipleTouchEnabled = true

    let initialBounds = CGRect(x: 0, y: 0, width: logicalWidth, height: logicalHeight)
    parent.insertSubview(paperView, at: 0)
    cardsView.frame = initialBounds
    cardsView.backgroundColor = .clear
    cardsView.isUserInteractionEnabled = false

    // Let PKCanvasView own zooming and scrolling natively so PencilKit's Metal
    // tile renderer re-rasterizes both existing and new strokes at full Retina
    // sharpness for every zoom scale. Never override viewForZooming(in:).
    canvasView.delegate = self
    canvasView.overrideUserInterfaceStyle = .light
    canvasView.isOpaque = false
    canvasView.backgroundColor = .clear
    canvasView.isScrollEnabled = true
    canvasView.minimumZoomScale = 0.5
    canvasView.maximumZoomScale = 4.0
    canvasView.bouncesZoom = true
    canvasView.alwaysBounceVertical = true
    canvasView.contentInsetAdjustmentBehavior = .never
    canvasView.contentSize = initialBounds.size
    canvasView.drawingPolicy = .default
    canvasView.isMultipleTouchEnabled = true
    canvasView.isDrawingEnabled = false

    canvasView.insertSubview(cardsView, at: 0)

    cardDoubleTap.numberOfTapsRequired = 2
    cardPan.maximumNumberOfTouches = 1
    cardLongPress.minimumPressDuration = 0.25
    cardLongPress.allowableMovement = 12
    cardLongPress.numberOfTouchesRequired = 1

    // Finger-only gestures on PKCanvasView so Apple Pencil ink drawing is never hijacked.
    let directOnly = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
    for gesture in [cardTap, cardDoubleTap, cardPan, cardLongPress] as [UIGestureRecognizer] {
      gesture.allowedTouchTypes = directOnly
      gesture.delegate = self
      canvasView.addGestureRecognizer(gesture)
    }
    canvasView.panGestureRecognizer.require(toFail: cardPan)

    parent.addSubview(canvasView)

    // Selection overlay sits above PKCanvasView in crisp screen coordinates.
    // Its resize handles and floating action bar accept both finger and Apple Pencil.
    selectionOverlay.onOpenSource = { [weak self] in
      self?.openSelectedCardSource()
    }
    selectionOverlay.onDeleteItem = { [weak self] in
      self?.deleteSelectedCard()
    }
    leftResizePan.maximumNumberOfTouches = 1
    rightResizePan.maximumNumberOfTouches = 1
    selectionOverlay.leftHandle.addGestureRecognizer(leftResizePan)
    selectionOverlay.rightHandle.addGestureRecognizer(rightResizePan)
    parent.addSubview(selectionOverlay)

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
    paperView.frame = bounds
    selectionOverlay.frame = bounds
    syncPaper()
    guard !canvasView.isZooming, !canvasView.isZoomBouncing else {
      syncSelectionOverlay()
      return
    }
    if canvasView.frame != bounds {
      canvasView.frame = bounds
    }
    let fit = max(0.25, min(4.0, bounds.width / logicalWidth))
    let currentScale = canvasView.zoomScale
    let wasFitted = fitScale.map { abs(currentScale - $0) < 0.001 } ?? true
    let top = (currentScale.isFinite && currentScale > 0) ? (canvasView.contentOffset.y / currentScale) : 0
    canvasView.minimumZoomScale = min(0.5, fit)
    if wasFitted && abs(currentScale - fit) > 0.001 {
      canvasView.zoomScale = fit
      canvasView.contentOffset = CGPoint(x: 0, y: max(0, top * fit))
    }
    fitScale = fit
    resizeLogicalContent()
    updateCardRenderScale(canvasView.zoomScale)
    ensureVerticalGrowth(extraLogicalY: 0)
    syncSelectionOverlay()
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
    if self.sessionId != sessionId {
      revision = 0
      pendingEvents.removeAll()
      pendingRemoteOps.removeAll()
      pendingSnapshot = nil
      isUserDrawing = false
      ready = false
      selectedItemId = nil
      pendingRevealHighlightId = nil
      pendingLocalItemOps.removeAll()
      selectionOverlay.hide()
    }
    self.docId = docId
    self.sessionId = sessionId
    self.writable = writable
    self.pickerVisible = pickerVisible
    canvasView.isDrawingEnabled = ready && writable && pickerVisible
    cardPan.isEnabled = writable && pickerVisible
    cardLongPress.isEnabled = writable && pickerVisible
    syncSelectionOverlay()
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
    syncPaper()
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
    applyDrawing(reconciler.load(strokes: file.strokes, items: file.items, clearUndo: clearUndo))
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

    let pendingDeleted = Set(pendingLocalItemOps.filter { $0.kind == "delete-item" }.map(\.itemId))
    let pendingMoved = Set(pendingLocalItemOps.filter { $0.kind == "move-item" || $0.kind == "upsert-item" }.map(\.itemId))

    var wireItems: [WireCanvasItem] = []
    wireItems.reserveCapacity(cards.count)
    for (idx, card) in cards.enumerated() {
      cardMetadataByHighlightId[card.highlightId] = card
      if pendingDeleted.contains(card.id) { continue }
      if pendingMoved.contains(card.id), let existing = cardViews[card.id] {
        wireItems.append(WireCanvasItem(
          id: card.id,
          z: card.z ?? idx,
          kind: "highlight",
          highlightId: card.highlightId,
          x: Double(existing.frame.minX),
          y: Double(existing.frame.minY),
          width: Double(existing.frame.width)
        ))
      } else {
        wireItems.append(WireCanvasItem(
          id: card.id,
          z: card.z ?? idx,
          kind: "highlight",
          highlightId: card.highlightId,
          x: card.x,
          y: card.y,
          width: card.width
        ))
      }
    }
    // Retain locally restored items whose upsert-item has not been acknowledged yet.
    let incomingIds = Set(wireItems.map(\.id))
    for op in pendingLocalItemOps where op.kind == "upsert-item" && !incomingIds.contains(op.itemId) {
      if let view = cardViews[op.itemId] {
        wireItems.append(WireCanvasItem(
          id: view.itemId,
          z: view.card.z ?? wireItems.count,
          kind: "highlight",
          highlightId: view.highlightId,
          x: Double(view.frame.minX),
          y: Double(view.frame.minY),
          width: Double(view.frame.width)
        ))
      }
    }
    reconciler.syncItems(wireItems)

    let nextIds = Set(wireItems.map(\.id))
    for (id, view) in cardViews where !nextIds.contains(id) {
      view.removeFromSuperview()
      cardViews.removeValue(forKey: id)
      if selectedItemId == id {
        selectedItemId = nil
      }
    }
    for card in cards where !pendingDeleted.contains(card.id) {
      if let view = cardViews[card.id] {
        if view !== draggedCard && view !== resizedCard {
          view.apply(card, preserveGeometry: pendingMoved.contains(card.id))
        }
        cardsView.bringSubviewToFront(view)
      } else {
        let view = HighlightCardView(card: card)
        cardsView.addSubview(view)
        cardViews[card.id] = view
      }
    }
    updateCardRenderScale(canvasView.zoomScale)
    ensureVerticalGrowth(extraLogicalY: 0)
    syncSelectionOverlay()

    if let pendingHighlight = pendingRevealHighlightId {
      pendingRevealHighlightId = nil
      revealHighlight(pendingHighlight)
    }
  }

  func getViewport() -> [String: Double] {
    let scale = max(0.25, canvasView.zoomScale)
    let offset = canvasView.contentOffset
    let bounds = canvasView.bounds
    let minX = max(0, Double(offset.x / scale))
    let minY = max(0, Double(offset.y / scale))
    let maxX = min(Double(logicalWidth), Double((offset.x + bounds.width) / scale))
    let maxY = max(minY + 64, Double((offset.y + bounds.height) / scale))
    return [
      "minX": minX,
      "minY": minY,
      "maxX": maxX,
      "maxY": maxY,
      "zoom": Double(scale),
    ]
  }

  func revealHighlight(_ highlightId: String) {
    let matching = cardViews.values
      .filter { $0.highlightId == highlightId }
      .sorted { a, b in
        let az = a.card.z ?? 0
        let bz = b.card.z ?? 0
        return az != bz ? az < bz : a.itemId < b.itemId
      }
    guard let target = matching.last else {
      pendingRevealHighlightId = highlightId
      return
    }
    pendingRevealHighlightId = nil
    selectCard(target.itemId)

    let scale = max(0.25, canvasView.zoomScale)
    let viewHeight = canvasView.bounds.height
    guard viewHeight > 0 else { return }
    let desiredY = target.frame.minY * scale - viewHeight * 0.25
    let maxOffsetY = max(0, canvasView.contentSize.height - viewHeight)
    let clampedY = min(maxOffsetY, max(0, desiredY))
    canvasView.setContentOffset(CGPoint(x: canvasView.contentOffset.x, y: clampedY), animated: true)
    syncSelectionOverlay()
  }

  private func selectCard(_ itemId: String?) {
    selectedItemId = itemId
    syncSelectionOverlay()
  }

  private func syncSelectionOverlay() {
    guard let id = selectedItemId,
          let cardView = cardViews[id],
          let parent else {
      selectionOverlay.hide()
      return
    }
    let screenRect = cardsView.convert(cardView.frame, to: parent)
    let interacting = (draggedCard === cardView) || (resizedCard === cardView)
    selectionOverlay.update(
      cardScreenRect: screenRect,
      viewportBounds: parent.bounds,
      card: cardView.card,
      writable: writable && pickerVisible,
      interacting: interacting
    )
  }

  private func openSelectedCardSource() {
    guard let id = selectedItemId, let view = cardViews[id] else { return }
    guard view.card.missing != true else { return }
    parent?.onItemAction([
      "docId": docId,
      "sessionId": sessionId,
      "kind": "jump-highlight",
      "highlightId": view.highlightId,
      "itemId": view.itemId,
    ])
  }

  private func deleteSelectedCard() {
    guard writable, pickerVisible, let id = selectedItemId else { return }
    guard let view = cardViews[id] else {
      selectCard(nil)
      return
    }
    let ops = reconciler.recordLocalItemDelete(id: id)
    guard !ops.isEmpty else { return }
    view.removeFromSuperview()
    cardViews.removeValue(forKey: id)
    selectCard(nil)
    emitLocalOps(ops)
    emitHistory()
  }

  private func card(at point: CGPoint) -> HighlightCardView? {
    let ordered = cardsView.subviews.reversed().compactMap { $0 as? HighlightCardView }
    if let exact = ordered.first(where: { $0.frame.contains(point) }) {
      return exact
    }
    let slop = min(14.0, 8.0 / max(0.25, canvasView.zoomScale))
    return ordered.first(where: { $0.frame.insetBy(dx: -slop, dy: -slop).contains(point) })
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    let point = touch.location(in: cardsView)
    let hit = card(at: point)
    if gestureRecognizer === cardTap {
      return hit != nil || selectedItemId != nil
    }
    if gestureRecognizer === cardDoubleTap {
      return hit != nil
    }
    if gestureRecognizer === cardPan {
      return writable && pickerVisible && selectedItemId != nil && hit?.itemId == selectedItemId
    }
    if gestureRecognizer === cardLongPress {
      return writable && pickerVisible && hit != nil && hit?.itemId != selectedItemId
    }
    return false
  }

  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    if (gestureRecognizer === cardTap && otherGestureRecognizer === cardDoubleTap)
      || (gestureRecognizer === cardDoubleTap && otherGestureRecognizer === cardTap)
    {
      return true
    }
    return false
  }

  @objc private func handleTap(_ tap: UITapGestureRecognizer) {
    let hit = card(at: tap.location(in: cardsView))
    if let view = hit {
      selectCard(view.itemId)
    } else if selectedItemId != nil {
      selectCard(nil)
    }
  }

  @objc private func handleDoubleTap(_ tap: UITapGestureRecognizer) {
    guard let view = card(at: tap.location(in: cardsView)) else { return }
    selectCard(view.itemId)
    guard view.card.missing != true else { return }
    parent?.onItemAction([
      "docId": docId,
      "sessionId": sessionId,
      "kind": "jump-highlight",
      "highlightId": view.highlightId,
      "itemId": view.itemId,
    ])
  }

  @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
    if pan.state == .began {
      guard let selectedId = selectedItemId, let view = cardViews[selectedId] else { return }
      draggedCard = view
      dragOrigin = view.frame.origin
      view.isLifted = true
      syncSelectionOverlay()
    }
    guard let view = draggedCard else { return }
    switch pan.state {
    case .began, .changed, .ended:
      let delta = pan.translation(in: cardsView)
      let x = max(0, min(logicalWidth - view.frame.width, dragOrigin.x + delta.x))
      let y = max(0, dragOrigin.y + delta.y)
      view.frame.origin = CGPoint(x: x, y: y)
      if pan.state == .ended {
        view.isLifted = false
        draggedCard = nil
        commitCardPlacement(view)
      }
      syncSelectionOverlay()
    case .cancelled, .failed:
      view.frame.origin = dragOrigin
      view.isLifted = false
      draggedCard = nil
      syncSelectionOverlay()
    default: break
    }
  }

  @objc private func handleLongPress(_ press: UILongPressGestureRecognizer) {
    switch press.state {
    case .began:
      let point = press.location(in: cardsView)
      guard writable, pickerVisible, let view = card(at: point) else { return }
      selectCard(view.itemId)
      draggedCard = view
      dragOrigin = view.frame.origin
      longPressStartPoint = point
      canvasView.isScrollEnabled = false
      view.isLifted = true
      let haptic = UIImpactFeedbackGenerator(style: .light)
      haptic.impactOccurred()
      syncSelectionOverlay()
    case .changed:
      guard let view = draggedCard else { return }
      let point = press.location(in: cardsView)
      let dx = point.x - longPressStartPoint.x
      let dy = point.y - longPressStartPoint.y
      let x = max(0, min(logicalWidth - view.frame.width, dragOrigin.x + dx))
      let y = max(0, dragOrigin.y + dy)
      view.frame.origin = CGPoint(x: x, y: y)
      syncSelectionOverlay()
    case .ended:
      canvasView.isScrollEnabled = true
      guard let view = draggedCard else { return }
      view.isLifted = false
      draggedCard = nil
      commitCardPlacement(view)
      syncSelectionOverlay()
    case .cancelled, .failed:
      canvasView.isScrollEnabled = true
      guard let view = draggedCard else { return }
      view.frame.origin = dragOrigin
      view.isLifted = false
      draggedCard = nil
      syncSelectionOverlay()
    default: break
    }
  }

  @objc private func handleLeftResize(_ pan: UIPanGestureRecognizer) {
    handleResize(pan, edge: .left)
  }

  @objc private func handleRightResize(_ pan: UIPanGestureRecognizer) {
    handleResize(pan, edge: .right)
  }

  private func handleResize(_ pan: UIPanGestureRecognizer, edge: CardResizeEdge) {
    guard writable, pickerVisible else { return }
    if pan.state == .began {
      guard let id = selectedItemId, let view = cardViews[id] else { return }
      resizedCard = view
      resizeStartFrame = view.frame
      resizeEdge = edge
      syncSelectionOverlay()
    }
    guard let view = resizedCard, let parent else { return }

    let scale = max(0.25, canvasView.zoomScale)
    let maxW = max(1, min(HighlightCardView.maxWidth, logicalWidth))
    let minW = min(HighlightCardView.minWidth, maxW)

    switch pan.state {
    case .began, .changed, .ended:
      let dx = pan.translation(in: parent).x / scale
      let nextX: CGFloat
      let nextWidth: CGFloat
      if resizeEdge == .right {
        let maxAllowed = min(maxW, max(minW, logicalWidth - resizeStartFrame.minX))
        nextX = resizeStartFrame.minX
        nextWidth = min(maxAllowed, max(minW, resizeStartFrame.width + dx))
      } else {
        let rightEdge = min(logicalWidth, resizeStartFrame.maxX)
        let minX = max(0, rightEdge - maxW)
        let maxX = max(minX, rightEdge - minW)
        nextX = min(maxX, max(minX, resizeStartFrame.minX + dx))
        nextWidth = max(minW, rightEdge - nextX)
      }
      view.resizeLayout(x: nextX, y: resizeStartFrame.minY, width: nextWidth)
      if pan.state == .ended {
        resizedCard = nil
        commitCardPlacement(view)
      }
      syncSelectionOverlay()
    case .cancelled, .failed:
      view.resizeLayout(x: resizeStartFrame.minX, y: resizeStartFrame.minY, width: resizeStartFrame.width)
      resizedCard = nil
      syncSelectionOverlay()
    default: break
    }
  }

  private func commitCardPlacement(_ view: HighlightCardView) {
    guard writable else { return }
    let ops = reconciler.recordLocalItemMove(
      id: view.itemId,
      x: Double(view.frame.minX),
      y: Double(view.frame.minY),
      width: Double(view.frame.width)
    )
    if !ops.isEmpty {
      emitLocalOps(ops)
      emitHistory()
    }
    ensureVerticalGrowth(extraLogicalY: view.frame.maxY)
  }

  private func applyItemDelta(_ delta: ItemReplayDelta) {
    for id in delta.deleted {
      if let view = cardViews.removeValue(forKey: id) {
        view.removeFromSuperview()
      }
      if selectedItemId == id {
        selectedItemId = nil
      }
    }
    for item in delta.moved {
      if let view = cardViews[item.id] {
        view.resizeLayout(x: CGFloat(item.x), y: CGFloat(item.y), width: CGFloat(item.width))
      }
    }
    for item in delta.upserted {
      let cached = cardMetadataByHighlightId[item.highlightId]
      let card = WireHighlightCard(
        id: item.id,
        z: item.z,
        highlightId: item.highlightId,
        x: item.x,
        y: item.y,
        width: item.width,
        color: cached?.color ?? "amber",
        quote: cached?.quote ?? "",
        citation: cached?.citation ?? "",
        pageLabel: cached?.pageLabel,
        annotation: cached?.annotation,
        missing: cached?.missing
      )
      if let existing = cardViews[item.id] {
        existing.apply(card)
      } else {
        let view = HighlightCardView(card: card)
        cardsView.addSubview(view)
        cardViews[item.id] = view
      }
    }
    updateCardRenderScale(canvasView.zoomScale)
    ensureVerticalGrowth(extraLogicalY: 0)
    syncSelectionOverlay()
  }

  func replay(redo: Bool) {
    guard ready, writable, !isUserDrawing else { return }
    captureDrawing()
    let result = reconciler.replay(redo: redo)
    if !result.ops.isEmpty {
      if result.strokesChanged {
        applyDrawing(reconciler.rebuildDrawing())
      }
      if !result.itemDelta.isEmpty {
        applyItemDelta(result.itemDelta)
      }
      emitLocalOps(result.ops)
    }
    emitHistory()
  }

  func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) {
    isUserDrawing = true
    if selectedItemId != nil {
      selectCard(nil)
    }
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

  func scrollViewDidZoom(_ scrollView: UIScrollView) {
    guard scrollView === canvasView else { return }
    syncBackgroundAndCards()
    centerContentHorizontally()
    syncSelectionOverlay()
  }

  func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
    guard scrollView === canvasView, scale.isFinite, scale > 0 else { return }
    syncBackgroundAndCards()
    updateCardRenderScale(scale)
    centerContentHorizontally()
    ensureVerticalGrowth(extraLogicalY: 0)
    syncSelectionOverlay()
  }

  private func updateCardRenderScale(_ zoomScale: CGFloat) {
    guard zoomScale.isFinite, zoomScale > 0 else { return }
    let screenScale = parent?.window?.screen.scale ?? 2.0
    let targetScale = min(6.0, max(1.0, screenScale * zoomScale))
    for view in cardViews.values {
      view.setRenderScale(targetScale)
    }
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard scrollView === canvasView else { return }
    syncPaper()
    syncSelectionOverlay()
    ensureVerticalGrowth(extraLogicalY: 0)
  }

  private func syncBackgroundAndCards() {
    let scale = canvasView.zoomScale
    guard scale.isFinite, scale > 0, logicalWidth > 0, logicalHeight > 0 else { return }
    let logicalBounds = CGRect(x: 0, y: 0, width: logicalWidth, height: logicalHeight)
    let scaledCenter = CGPoint(x: logicalWidth * scale * 0.5, y: logicalHeight * scale * 0.5)
    let scaleTransform = CGAffineTransform(scaleX: scale, y: scale)
    syncPaper()
    cardsView.transform = scaleTransform
    cardsView.bounds = logicalBounds
    cardsView.center = scaledCenter
    canvasView.sendSubviewToBack(cardsView)
  }

  private func syncPaper() {
    let offset = canvasView.contentOffset
    paperView.update(
      origin: CGPoint(x: -offset.x, y: -offset.y),
      zoom: canvasView.zoomScale,
      size: CGSize(width: logicalWidth, height: logicalHeight)
    )
  }

  private func centerContentHorizontally() {
    let boundsWidth = canvasView.bounds.width
    let contentWidth = canvasView.contentSize.width
    guard boundsWidth.isFinite, contentWidth.isFinite, boundsWidth > 0 else { return }
    let insetX = max(0, (boundsWidth - contentWidth) * 0.5)
    if abs(canvasView.contentInset.left - insetX) > 0.5 {
      canvasView.contentInset = UIEdgeInsets(top: 0, left: insetX, bottom: 0, right: insetX)
    }
  }

  private func resizeLogicalContent() {
    let scale = canvasView.zoomScale
    guard scale.isFinite, scale > 0, logicalWidth > 0, logicalHeight > 0 else { return }
    let nextSize = CGSize(width: logicalWidth * scale, height: logicalHeight * scale)
    if abs(canvasView.contentSize.width - nextSize.width) > 0.5
      || abs(canvasView.contentSize.height - nextSize.height) > 0.5
    {
      canvasView.contentSize = nextSize
    }
    syncBackgroundAndCards()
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
    guard !isUpdatingContentSize, !canvasView.isZooming, !canvasView.isZoomBouncing else { return }
    let scale = canvasView.zoomScale
    guard scale.isFinite, scale > 0, canvasView.bounds.height > 0 else { return }
    let safeExtraY = extraLogicalY.isFinite ? max(0, extraLogicalY) : 0
    let visibleBottom = max(0, (canvasView.contentOffset.y + canvasView.bounds.height) / scale)
    let viewportHeight = max(512, canvasView.bounds.height / scale)
    let cardBottom = cardViews.values
      .map { Self.finiteMaxY($0.frame) }
      .max() ?? 0
    let threshold = max(safeExtraY, cardBottom, visibleBottom) + viewportHeight
    guard threshold.isFinite else { return }
    let required = min(262_144, max(logicalHeight, ceil(threshold / 1024) * 1024))
    if required > logicalHeight {
      isUpdatingContentSize = true
      logicalHeight = required
      resizeLogicalContent()
      isUpdatingContentSize = false
    }
  }

  func acknowledge(_ revision: Int) {
    pendingEvents.removeAll { ($0["revision"] as? Int ?? 0) <= revision }
    pendingLocalItemOps.removeAll { $0.revision <= revision }
  }

  func finishSession() -> [[String: Any]] {
    captureDrawing()
    ready = false
    selectedItemId = nil
    selectionOverlay.hide()
    canvasView.isScrollEnabled = true
    canvasView.isDrawingEnabled = false
    cardPan.isEnabled = false
    cardLongPress.isEnabled = false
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
    for op in ops {
      switch op.kind {
      case "upsert-item":
        if let id = op.item?.id {
          pendingLocalItemOps.append((revision: revision, kind: op.kind, itemId: id))
        }
      case "move-item", "delete-item":
        if let id = op.id {
          pendingLocalItemOps.append((revision: revision, kind: op.kind, itemId: id))
        }
      default: break
      }
    }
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
