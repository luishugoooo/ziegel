import {
  type HighlightColor,
  highlightsInReadingOrder,
  type PdfHighlightAnchor,
  type SourceHighlight,
  type SourceItem,
} from '@ziegel/shared';
import {
  AlignLeft,
  ChevronLeft,
  ChevronRight,
  Eraser,
  Fingerprint,
  Hand,
  Highlighter,
  MessageSquare,
  Minus,
  Palette,
  PenLine,
  Plus,
  Redo2,
  Search,
  Undo2,
  X,
} from 'lucide-react';
import {
  GlobalWorkerOptions,
  getDocument,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { readBlob } from './bridge';
import { clamp, rotate, turnRect } from './geometry';
import { type Mode, Page } from './Page';
import type { Project } from './project';
import { Swatches, Tool } from './ui';

declare const PDF_WORKER: string;
GlobalWorkerOptions.workerSrc = URL.createObjectURL(
  new Blob([PDF_WORKER], { type: 'text/javascript' }),
);

export type Jump = { page: number; highlight?: string };
interface Props {
  project: Project;
  source: SourceItem;
  jump?: Jump;
  annotate: (h: SourceHighlight) => void;
}
type Change = { h: SourceHighlight; remove: boolean };
function selection() {
  const sel = window.getSelection();
  const text = sel?.toString().trim();
  if (!sel?.rangeCount || !text) return;
  const range = sel.getRangeAt(0);
  const parts = [];
  for (const layer of document.querySelectorAll<HTMLElement>('.textLayer')) {
    if (!range.intersectsNode(layer)) continue;
    const surface = layer.parentElement;
    if (!surface) continue;
    const box = surface.getBoundingClientRect();
    const rects = [];
    for (const rect of range.getClientRects()) {
      if (
        rect.width < 1 ||
        rect.height < 1 ||
        rect.top < box.top - 2 ||
        rect.bottom > box.bottom + 2 ||
        rect.width > box.width + 2
      )
        continue;
      const x = clamp((rect.left - box.left) / box.width),
        y = clamp((rect.top - box.top) / box.height);
      rects.push(
        turnRect(
          {
            x,
            y,
            width: clamp(rect.width / box.width, 0, 1 - x),
            height: clamp(rect.height / box.height, 0, 1 - y),
          },
          -Number(surface.dataset.rotation),
        ),
      );
    }
    if (rects.length)
      parts.push({ page: Number(surface.parentElement?.dataset.page), rects });
  }
  const [first, ...continuations] = parts;
  if (first)
    return {
      text,
      anchor: {
        kind: 'pdf',
        ...first,
        ...(continuations.length ? { continuations } : {}),
      } satisfies PdfHighlightAnchor,
    };
}
export function Reader({ project, source, jump, annotate }: Props) {
  const hash = source.attachment?.sha256 ?? '';
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [pages, setPages] = useState(new Map<number, PDFPageProxy>());
  const [visible, setVisible] = useState(new Set<number>());
  const [failure, setFailure] = useState(''),
    [attempt, retry] = useState(0);
  const [mode, setMode] = useState<Mode>('select'),
    [color, setColor] = useState<HighlightColor>('amber');
  const previousMode = useRef<Mode>('pen');
  const [finger, setFinger] = useState(false);
  const [theme, setTheme] = useState('Paper');
  const [panel, setPanel] = useState(''),
    [query, setQuery] = useState(''),
    [hits, setHits] = useState<number[]>([]);
  const [searching, setSearching] = useState(false);
  const [outline, setOutline] = useState<{ title: string; page: number }[]>([]);
  const [quote, setQuote] = useState<ReturnType<typeof selection>>();
  const [zoom, setZoom] = useState(1),
    [size, setSize] = useState(0),
    [current, setCurrent] = useState(1);
  const [focus, setFocus] = useState<string>();
  const [undo, setUndo] = useState<Change[]>([]),
    [redo, setRedo] = useState<Change[]>([]);
  const scroll = useRef<HTMLDivElement>(null),
    stack = useRef<HTMLDivElement>(null);
  const saved = useRef(
    project.positions[hash] ?? { page: 1, at: Date.now(), fraction: 0 },
  );
  const first = pages.get(1);
  const width = Math.max(1, (size - 24) * zoom);
  const marks = useMemo(
    () =>
      highlightsInReadingOrder(
        source.highlights.filter(
          (h) => h.attachmentSha256 === hash && h.anchor.kind === 'pdf',
        ),
      ),
    [hash, source.highlights],
  );
  const go = useCallback((page: number, fraction = 0) => {
    const node = stack.current?.children[page - 1] as HTMLElement | undefined;
    if (node && scroll.current)
      scroll.current.scrollTop = node.offsetTop + node.offsetHeight * fraction;
  }, []);
  const writable = project.writable;
  useEffect(() => {
    const abort = new AbortController();
    let task: ReturnType<typeof getDocument> | undefined;
    async function open() {
      if (attempt) setFailure('');
      const data = await readBlob(project.ref.id, hash, abort.signal, 'pdf');
      abort.signal.throwIfAborted();
      task = getDocument({ data, useWasm: false, useSystemFonts: true });
      const doc = await task.promise;
      const page = await doc.getPage(1);
      if (abort.signal.aborted) return;
      setPages(new Map([[1, page]]));
      setPdf(doc);
      void doc
        .getPageLabels()
        .then((labels) => {
          if (!abort.signal.aborted) project.setPageLabels(hash, labels);
        })
        .catch(() => {});
      const items = (await doc.getOutline()) ?? [];
      const result = [];
      for (const item of items) {
        const dest =
          typeof item.dest === 'string'
            ? await doc.getDestination(item.dest)
            : item.dest;
        if (dest?.[0] != null)
          result.push({
            title: item.title,
            page:
              (typeof dest[0] === 'number'
                ? dest[0]
                : await doc.getPageIndex(dest[0])) + 1,
          });
      }
      setOutline(result);
    }
    void open().catch((error) => {
      if (!abort.signal.aborted) setFailure(String(error));
    });
    return () => {
      abort.abort();
      void task?.destroy();
    };
  }, [hash, project, attempt]);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setSize(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const el = scroll.current;
    if (!el || !pdf) return;
    const shown = new Set<number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const item of entries) {
          const n = Number((item.target as HTMLElement).dataset.page);
          if (item.isIntersecting) shown.add(n);
          else shown.delete(n);
        }
        setVisible(new Set(shown));
      },
      { root: el, rootMargin: '500px 0px' },
    );
    for (const child of stack.current?.children ?? []) observer.observe(child);
    return () => observer.disconnect();
  }, [pdf]);
  useEffect(() => {
    if (!pdf) return;
    let cancelled = false;
    for (const n of visible)
      if (!pages.has(n))
        void pdf
          .getPage(n)
          .then((p) => {
            if (!cancelled) setPages((last) => new Map(last).set(n, p));
          })
          .catch((e) => {
            if (!cancelled) setFailure(String(e));
          });
    return () => {
      cancelled = true;
    };
  }, [pdf, visible, pages]);
  useEffect(() => {
    let cancelled = false;
    const term = query.trim().toLowerCase();
    setHits([]);
    setSearching(Boolean(pdf && term));
    async function search() {
      if (!pdf || !term) return;
      const matches = [];
      for (let n = 1; n <= pdf.numPages && !cancelled; n++) {
        const content = await (await pdf.getPage(n)).getTextContent();
        if (
          content.items
            .map((item) => ('str' in item ? item.str : ''))
            .join(' ')
            .toLowerCase()
            .includes(term)
        )
          matches.push(n);
      }
      if (!cancelled) {
        setHits(matches);
        setSearching(false);
        if (matches.length) go(matches[0]);
      }
    }
    const timer = setTimeout(
      () =>
        void search().catch((e) => {
          if (!cancelled) project.fail(e);
        }),
      300,
    );
    return () => {
      clearTimeout(timer);
      cancelled = true;
    };
  }, [pdf, query, project, go]);
  const zoomAnchor = useRef<{
    page: number;
    fraction: number;
    x: number;
    y: number;
    left: number;
  } | null>(null);
  useLayoutEffect(() => {
    const position = saved.current;
    const anchor = zoomAnchor.current;
    if (anchor && scroll.current) {
      go(anchor.page, anchor.fraction);
      scroll.current.scrollTop -= anchor.y;
      scroll.current.scrollLeft = 12 + width * anchor.left - anchor.x;
      zoomAnchor.current = null;
    } else if (position && width > 1) go(position.page, position.fraction);
  }, [width, go]);
  const revealMark = useEffectEvent((id: string, page: PDFPageProxy) => {
    const anchor = marks.find((mark) => mark.id === id)?.anchor;
    const node = stack.current?.children[page.pageNumber - 1] as
      | HTMLElement
      | undefined;
    const view = scroll.current;
    if (
      !node ||
      !view ||
      anchor?.kind !== 'pdf' ||
      anchor.page !== page.pageNumber
    )
      return;
    const point = anchor.rects[0] ?? anchor.strokes?.[0]?.points[0];
    if (!point) return;
    const { x, y } = rotate(point, page.rotate);
    view.scrollTop =
      node.offsetTop + node.offsetHeight * y - view.clientHeight * 0.3;
    view.scrollLeft =
      node.offsetLeft + node.offsetWidth * x - view.clientWidth * 0.3;
    setFocus(id);
  });
  const measured = size > 0;
  useLayoutEffect(() => {
    if (!pdf || !measured) return;
    go(
      jump?.page ?? saved.current?.page ?? 1,
      jump ? 0 : saved.current?.fraction,
    );
    const id = jump?.highlight;
    if (id) {
      let cancelled = false;
      let timer: ReturnType<typeof setTimeout>;
      void pdf
        .getPage(jump.page)
        .then((page) => {
          if (cancelled) return;
          revealMark(id, page);
          timer = setTimeout(() => setFocus(undefined), 1500);
        })
        .catch(() => {
          /* The document may have closed during navigation. */
        });
      return () => {
        cancelled = true;
        clearTimeout(timer);
        setFocus(undefined);
      };
    }
  }, [pdf, jump, measured, go]);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout>;
    function record() {
      const p = saved.current;
      if (p) project.position(hash, p.page, p.fraction);
    }
    const onScroll = () => {
      const list = stack.current;
      if (!list) return;
      let lo = 0,
        hi = list.children.length - 1;
      if (hi < 0) return;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if ((list.children[mid] as HTMLElement).offsetTop <= el.scrollTop + 16)
          lo = mid;
        else hi = mid - 1;
      }
      const node = list.children[lo] as HTMLElement;
      saved.current = {
        page: lo + 1,
        at: Date.now(),
        fraction: clamp((el.scrollTop - node.offsetTop) / node.offsetHeight),
      };
      setCurrent(lo + 1);
      clearTimeout(timer);
      timer = setTimeout(record, 400);
    };
    el.addEventListener('scroll', onScroll);
    return () => {
      el.removeEventListener('scroll', onScroll);
      clearTimeout(timer);
      record();
    };
  }, [hash, project]);
  useEffect(() => {
    const el = scroll.current;
    if (!el) return;
    const content = stack.current;
    if (!content) return;
    let preview = zoom;
    let distance = 0,
      writing = false;
    function pointer(e: PointerEvent) {
      if (e.pointerType === 'pen')
        writing = e.type === 'pointerdown' && mode !== 'select';
    }
    const touch = (e: TouchEvent) => {
      const fingers = [...e.touches];
      if (
        writing ||
        (mode !== 'select' &&
          fingers.some((t) => 'touchType' in t && t.touchType === 'stylus'))
      ) {
        e.preventDefault();
        return;
      }
      if (finger && mode !== 'select') return;
      if (fingers.length !== 2) {
        if (distance) {
          content.style.transform = '';
          if (preview !== zoom) setZoom(preview);
          else zoomAnchor.current = null;
        }
        distance = 0;
        return;
      }
      e.preventDefault();
      const [a, b] = fingers;
      const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      // Preview the pinch without rebuilding three canvases per visible page
      // on every move. Commit once and keep the same point under the fingers.
      if (!distance) {
        const rect = el.getBoundingClientRect();
        const x = (a.clientX + b.clientX) / 2 - rect.left,
          y = (a.clientY + b.clientY) / 2 - rect.top;
        const top = el.scrollTop + y,
          left = el.scrollLeft + x;
        const node = Array.from(content.children).find((child) => {
          const page = child as HTMLElement;
          return page.offsetTop + page.offsetHeight >= top;
        }) as HTMLElement | undefined;
        if (!node) return;
        zoomAnchor.current = {
          page: Number(node.dataset.page),
          fraction: clamp((top - node.offsetTop) / node.offsetHeight),
          left: (left - 12) / width,
          x,
          y,
        };
        content.style.transformOrigin = `${left}px ${top}px`;
        distance = d;
      } else {
        preview = clamp((zoom * d) / distance, 1, 4);
        content.style.transform = `scale(${preview / zoom})`;
      }
    };
    for (const name of ['pointerdown', 'pointerup', 'pointercancel'] as const)
      el.addEventListener(name, pointer);
    for (const name of [
      'touchstart',
      'touchmove',
      'touchend',
      'touchcancel',
    ] as const)
      el.addEventListener(name, touch, { passive: false });
    return () => {
      content.style.transform = '';
      for (const name of ['pointerdown', 'pointerup', 'pointercancel'] as const)
        el.removeEventListener(name, pointer);
      for (const name of [
        'touchstart',
        'touchmove',
        'touchend',
        'touchcancel',
      ] as const)
        el.removeEventListener(name, touch);
    };
  }, [mode, finger, zoom, width]);
  useEffect(() => {
    const changed = () => setQuote(selection());
    document.addEventListener('selectionchange', changed);
    return () => document.removeEventListener('selectionchange', changed);
  }, []);
  function change(h: SourceHighlight, remove = false) {
    project.highlight(source, h, remove);
    setUndo([...undo.slice(-49), { h, remove }]);
    setRedo([]);
  }
  function add(anchor: PdfHighlightAnchor, text = '', comment = false) {
    const date = new Date().toISOString();
    const user = project.session?.user;
    const h: SourceHighlight = {
      id: crypto.randomUUID(),
      sourceId: source.id,
      attachmentSha256: hash,
      color,
      text,
      anchor,
      createdAt: date,
      updatedAt: date,
      ...(user?.name ? { author: { id: user.id, name: user.name } } : {}),
    };
    change(h);
    window.getSelection()?.removeAllRanges();
    if (comment) annotate(h);
  }
  function history(back: boolean) {
    const list = back ? undo : redo;
    const entry = list.at(-1);
    if (!entry) return;
    const currentMark = marks.find((mark) => mark.id === entry.h.id);
    const removing = back ? !entry.remove : entry.remove;
    if (Boolean(currentMark) === removing) {
      if (currentMark) entry.h = currentMark;
      project.highlight(source, entry.h, removing);
    }
    (back ? setUndo : setRedo)(list.slice(0, -1));
    (back ? setRedo : setUndo)((prev) => [...prev, entry]);
  }
  function chooseMode(next: Mode) {
    if (mode !== next) {
      previousMode.current = mode;
      setMode(next);
    }
  }
  useEffect(() => {
    function shortcut(e: Event) {
      if (!writable || document.querySelector('dialog[open]')) return;
      switch ((e as CustomEvent).detail) {
        case 'color':
          toggle('Color');
          break;
        case 'previous':
          chooseMode(previousMode.current);
          break;
        case 'eraser':
          chooseMode(mode === 'eraser' ? previousMode.current : 'eraser');
          break;
      }
    }
    window.addEventListener('ziegel-pencil', shortcut);
    return () => window.removeEventListener('ziegel-pencil', shortcut);
  });
  function toggle(name: string) {
    setPanel(panel === name ? '' : name);
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        (e.target as HTMLElement).closest('input,textarea,.note')
      )
        return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
        e.preventDefault();
        setPanel('Search');
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'z' && writable) {
        e.preventDefault();
        history(!e.shiftKey);
      }
      if (e.key === 'Escape' && (panel || mode !== 'select')) {
        e.stopImmediatePropagation();
        setPanel('');
        setMode('select');
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const defaultSize = first?.getViewport({ scale: 1 });
  return (
    <section className="reader">
      <div className="bar row">
        <Tool
          label="Outline and annotations"
          icon={AlignLeft}
          active={panel === 'List'}
          onClick={() => toggle('List')}
        />
        <Tool
          label="Find in PDF"
          icon={Search}
          active={panel === 'Search'}
          onClick={() => toggle('Search')}
        />
        <button type="button" onClick={() => toggle('Page')}>
          {current} / {pdf?.numPages ?? '…'}
        </button>
        <Tool
          icon={Minus}
          label="Zoom out"
          disabled={zoom <= 1}
          onClick={() => setZoom(clamp(zoom - 0.25, 1, 4))}
        />
        <Tool
          icon={Plus}
          label="Zoom in"
          disabled={zoom >= 4}
          onClick={() => setZoom(clamp(zoom + 0.25, 1, 4))}
        />
        <button
          type="button"
          onClick={() =>
            setTheme(
              theme === 'Paper'
                ? 'Sepia'
                : theme === 'Sepia'
                  ? 'Night'
                  : 'Paper',
            )
          }
        >
          {theme}
        </button>
      </div>
      {panel === 'Search' && (
        <div className="bar row">
          <input
            aria-label="Search PDF"
            placeholder="Find in document"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <small>{searching ? '…' : `${hits.length} pages`}</small>
          <Tool
            label="Previous match"
            icon={ChevronLeft}
            disabled={!hits.length}
            onClick={() =>
              go(hits.findLast((n) => n < current) ?? hits[hits.length - 1])
            }
          />
          <Tool
            label="Next match"
            icon={ChevronRight}
            disabled={!hits.length}
            onClick={() => go(hits.find((n) => n > current) ?? hits[0])}
          />
          <Tool
            label="Close search"
            icon={X}
            onClick={() => {
              setPanel('');
              setQuery('');
            }}
          />
        </div>
      )}
      {panel === 'Page' && (
        <form
          className="bar row"
          onSubmit={(e) => {
            e.preventDefault();
            go(Number(new FormData(e.currentTarget).get('page')));
            setPanel('');
          }}
        >
          <input
            name="page"
            type="number"
            aria-label="Page number"
            min={1}
            max={pdf?.numPages}
            required
            defaultValue={current}
          />
          <button type="submit">Go to page</button>
          <button type="button" onClick={() => setZoom(1)}>
            Fit width
          </button>
        </form>
      )}
      {panel === 'List' && (
        <div className="listing">
          {outline.map((item) => (
            <button
              type="button"
              key={item.title + item.page}
              onClick={() => {
                go(item.page);
                setPanel('');
              }}
            >
              {item.title} · {item.page}
            </button>
          ))}
          <h3>Annotations</h3>
          {!marks.length && <p>No annotations yet</p>}
          {marks.map((h) => (
            <button
              type="button"
              key={h.id}
              onClick={() => {
                if (h.anchor.kind === 'pdf') go(h.anchor.page);
                setPanel('');
                annotate(h);
              }}
            >
              p. {h.anchor.kind === 'pdf' && h.anchor.page} ·{' '}
              {h.annotation || h.text || 'Ink'}
            </button>
          ))}
        </div>
      )}
      <div className={`pages ${theme}`} ref={scroll}>
        {failure ? (
          <button
            type="button"
            className="error"
            onClick={() => retry(attempt + 1)}
          >
            {failure} · Retry
          </button>
        ) : (
          !pdf && <p>Opening PDF…</p>
        )}
        <div className="stack" ref={stack} style={{ width: width + 24 }}>
          {pdf &&
            defaultSize &&
            Array.from({ length: pdf.numPages }, (_, i) => {
              const n = i + 1,
                page = pages.get(n),
                dims = page?.getViewport({ scale: 1 }) ?? defaultSize;
              return (
                <div
                  key={n}
                  className="paper"
                  data-page={n}
                  style={{ height: (width * dims.height) / dims.width }}
                >
                  {visible.has(n) && page && (
                    <Page
                      page={page}
                      width={width}
                      marks={marks}
                      finger={finger}
                      mode={writable ? mode : 'select'}
                      color={color}
                      draw={(anchor) => add(anchor)}
                      select={(h, erase) =>
                        erase ? change(h, true) : annotate(h)
                      }
                      query={query.trim()}
                      focus={focus}
                    />
                  )}
                </div>
              );
            })}
        </div>
      </div>
      {writable && (
        <>
          {(panel === 'Color' || quote) && (
            <div className="bar row" onPointerDown={(e) => e.preventDefault()}>
              <Swatches color={color} choose={setColor} />
              {!quote && (
                <Tool
                  icon={Fingerprint}
                  label="Draw with finger"
                  active={finger}
                  onClick={() => setFinger(!finger)}
                />
              )}
              {quote && (
                <>
                  <button
                    type="button"
                    onClick={() => add(quote.anchor, quote.text)}
                  >
                    Highlight
                  </button>
                  <Tool
                    label="Comment on selection"
                    icon={MessageSquare}
                    onClick={() => add(quote.anchor, quote.text, true)}
                  />
                </>
              )}
            </div>
          )}
          <div className="bar row tools">
            {(
              [
                ['select', Hand, 'Select text'],
                ['pen', PenLine, 'Pen'],
                ['highlighter', Highlighter, 'Highlighter'],
                ['eraser', Eraser, 'Stroke eraser'],
              ] as const
            ).map(([m, icon, label]) => (
              <Tool
                key={m}
                icon={icon}
                label={label}
                active={mode === m}
                onClick={() => chooseMode(m)}
              />
            ))}
            <Tool
              icon={Palette}
              label="Ink color"
              active={panel === 'Color'}
              onClick={() => toggle('Color')}
            />
            <Tool
              label="Undo"
              icon={Undo2}
              disabled={!undo.length}
              onClick={() => history(true)}
            />
            <Tool
              label="Redo"
              icon={Redo2}
              disabled={!redo.length}
              onClick={() => history(false)}
            />
          </div>
        </>
      )}
    </section>
  );
}
