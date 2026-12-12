import type {
  FreehandStroke,
  HighlightColor,
  PdfHighlightAnchor,
  SourceHighlight,
} from '@ziegel/shared';
import { type PDFPageProxy, TextLayer } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { clamp, hit, pageRects, rotate, turnRect } from './geometry';
import { colors } from './ui';

export type Mode = 'select' | 'pen' | 'highlighter' | 'eraser';
interface Props {
  page: PDFPageProxy;
  width: number;
  mode: Mode;
  finger: boolean;
  color: HighlightColor;
  marks: SourceHighlight[];
  query: string;
  draw: (anchor: PdfHighlightAnchor) => void;
  select: (h: SourceHighlight, erase: boolean) => void;
  focus?: string;
}
function stroke(
  ctx: CanvasRenderingContext2D,
  s: FreehandStroke,
  color: HighlightColor,
  rotation: number,
) {
  const { width: w, height: h } = ctx.canvas;
  ctx.strokeStyle = colors[color];
  ctx.globalAlpha = s.style === 'highlighter' ? 0.42 : 1;
  ctx.lineWidth = s.width * Math.min(w, h);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  for (const point of s.points) {
    const { x, y } = rotate(point, rotation);
    ctx.lineTo(x * w, y * h);
  }
  if (s.points.length === 1) {
    const p = rotate(s.points[0], rotation);
    ctx.lineTo(p.x * w + 0.01, p.y * h);
  }
  ctx.stroke();
}
export function Page({
  page,
  width,
  marks,
  mode,
  finger,
  color,
  draw,
  select,
  query,
  focus,
}: Props) {
  const paper = useRef<HTMLCanvasElement>(null),
    ink = useRef<HTMLCanvasElement>(null),
    draft = useRef<HTMLCanvasElement>(null),
    layer = useRef<HTMLDivElement>(null);
  const active = useRef<{ id: number; stroke: FreehandStroke } | null>(null);
  const [error, setError] = useState('');
  const [textReady, setTextReady] = useState(false);
  useEffect(() => {
    if (!textReady || !layer.current) return;
    const term = query.toLowerCase();
    for (const span of layer.current.querySelectorAll('span')) {
      span.classList.toggle(
        'match',
        Boolean(term && span.textContent?.toLowerCase().includes(term)),
      );
    }
  }, [query, textReady]);
  const n = page.pageNumber,
    rotation = page.rotate;
  const base = page.getViewport({ scale: 1 });
  const height = (width * base.height) / base.width;
  const ratio = Math.min(
    devicePixelRatio,
    Math.sqrt(4_000_000 / (width * height)),
    4096 / Math.max(width, height),
  );
  const w = Math.round(width * ratio),
    h = Math.round(height * ratio);
  useEffect(() => {
    const canvas = paper.current,
      container = layer.current;
    if (!canvas || !container) return;
    setTextReady(false);
    const scale = width / base.width;
    const viewport = page.getViewport({ scale });
    container.style.setProperty(
      '--total-scale-factor',
      String(scale * page.userUnit),
    );
    const text = new TextLayer({
      viewport,
      container,
      textContentSource: page.streamTextContent(),
    });
    const render = page.render({
      canvas,
      viewport,
      transform: [ratio, 0, 0, ratio, 0, 0],
    });
    let disposed = false;
    void Promise.all([render.promise, text.render()])
      .then(() => {
        if (!disposed) setTextReady(true);
      })
      .catch((e) => {
        if (!disposed) setError(String(e));
      });
    return () => {
      disposed = true;
      render.cancel();
      text.cancel();
      container.replaceChildren();
      page.cleanup();
    };
  }, [page, width, ratio, base.width]);
  useLayoutEffect(() => {
    const ctx = ink.current?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    for (const mark of marks) {
      const a = mark.anchor;
      if (a.kind !== 'pdf') continue;
      ctx.fillStyle = colors[mark.color];
      ctx.globalAlpha = focus === mark.id ? 0.72 : 0.37;
      for (const rect of pageRects(mark, n)) {
        const r = turnRect(rect, rotation);
        ctx.fillRect(r.x * w, r.y * h, r.width * w, r.height * h);
      }
      if (a.page === n)
        for (const s of a.strokes ?? []) stroke(ctx, s, mark.color, rotation);
    }
  }, [marks, n, rotation, w, h, focus]);
  function point(e: { clientX: number; clientY: number }) {
    const rect = paper.current?.getBoundingClientRect();
    return rect
      ? rotate(
          {
            x: clamp((e.clientX - rect.left) / rect.width),
            y: clamp((e.clientY - rect.top) / rect.height),
          },
          -rotation,
        )
      : { x: 0, y: 0 };
  }
  function target(e: PointerEvent | React.MouseEvent, erase: boolean) {
    const p = point(e);
    const mark = marks.findLast(
      (item) =>
        (!erase ||
          (item.anchor.kind === 'pdf' && item.anchor.strokes?.length)) &&
        hit(
          item,
          n,
          p,
          rotation % 180 ? height : width,
          rotation % 180 ? width : height,
        ),
    );
    if (mark) select(mark, erase);
  }
  function move(e: PointerEvent) {
    const current = active.current;
    if (!current || current.id !== e.pointerId) return;
    const events = e.nativeEvent.getCoalescedEvents?.();
    for (const event of events?.length ? events : [e])
      current.stroke.points.push(point(event));
    const ctx = draft.current?.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, w, h);
      stroke(ctx, current.stroke, color, rotation);
    }
  }
  function finish(e: PointerEvent, cancel = false) {
    const current = active.current;
    if (current?.id !== e.pointerId) return;
    active.current = null;
    draft.current?.getContext('2d')?.clearRect(0, 0, w, h);
    if (!cancel)
      draw({ kind: 'pdf', page: n, rects: [], strokes: [current.stroke] });
  }
  return (
    <div
      onPointerUpCapture={(e) => {
        if (mode === 'select' && window.getSelection()?.isCollapsed)
          target(e, false);
      }}
      className={`surface ${mode}`}
      style={{ touchAction: finger && mode !== 'select' ? 'none' : undefined }}
      data-rotation={rotation}
      onPointerDown={(e) => {
        if (
          (e.pointerType === 'touch' && (!finger || !e.isPrimary)) ||
          mode === 'select' ||
          active.current
        )
          return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        if (mode === 'eraser' || e.button === 5) {
          target(e, true);
          return;
        }
        active.current = {
          id: e.pointerId,
          stroke: {
            style: mode,
            width: mode === 'pen' ? 0.0035 : 0.025,
            points: [point(e)],
          },
        };
        move(e);
      }}
      onPointerMove={move}
      onPointerUp={(e) => finish(e)}
      onPointerCancel={(e) => finish(e, true)}
    >
      <canvas ref={paper} width={w} height={h} />
      <div className="textLayer" ref={layer} />
      <canvas className="ink" ref={ink} width={w} height={h} />
      <canvas className="ink" ref={draft} width={w} height={h} />
      {error && <p className="error">{error}</p>}
    </div>
  );
}
