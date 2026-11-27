import type { HighlightColor, TextQuoteAnchor } from '@ziegel/shared';

interface TextRun {
  textStart: number;
  textEnd: number;
  node: Text;
  nodeStart: number;
  nodeEnd: number;
  collapsed?: boolean;
}

export interface CanonicalTextMap {
  text: string;
  runs: TextRun[];
  nodeRuns: Map<Text, TextRun[]>;
  headings: HTMLElement[];
}

const blockElements = new Set(
  'ADDRESS ARTICLE ASIDE BLOCKQUOTE CAPTION DD DETAILS DIV DL DT FIGCAPTION FIGURE FOOTER H1 H2 H3 H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION SUMMARY TABLE TBODY TD TFOOT TH THEAD TR UL'.split(
    ' ',
  ),
);
const hiddenInlineStyle =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\s*(?:!\s*important)?\s*(?:;|$)/i;

function isAsciiSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isElementHidden(el: HTMLElement): boolean {
  if (
    el.matches(
      'script,style,template,noscript,[hidden],[aria-hidden="true"],[data-ziegel-ui],[data-ziegel-theme]',
    )
  ) {
    return true;
  }
  if (
    el.namespaceURI === 'http://www.w3.org/2000/svg' &&
    el.matches(
      'defs,desc,title,symbol,clipPath,mask,pattern,linearGradient,radialGradient',
    )
  ) {
    return true;
  }
  const styleAttr =
    typeof el.getAttribute === 'function' ? el.getAttribute('style') : null;
  return Boolean(styleAttr && hiddenInlineStyle.test(styleAttr));
}

export function buildCanonicalTextMap(doc: Document): CanonicalTextMap {
  const runs: TextRun[] = [];
  const nodeRuns = new Map<Text, TextRun[]>();
  const chunks: string[] = [];
  const headings: HTMLElement[] = [];
  let textLength = 0;
  let pendingStart: { node: Text; offset: number } | undefined;
  let pendingEnd: { node: Text; offset: number } | undefined;
  let newline = false;

  function addRun(run: TextRun) {
    runs.push(run);
    let list = nodeRuns.get(run.node);
    if (!list) {
      list = [];
      nodeRuns.set(run.node, list);
    }
    list.push(run);
  }

  function boundary() {
    pendingStart = undefined;
    pendingEnd = undefined;
    newline = true;
  }

  function flushSeparator() {
    if (newline && textLength > 0) {
      chunks.push('\n');
      textLength += 1;
    } else if (pendingStart && pendingEnd) {
      const start = textLength;
      chunks.push(' ');
      textLength += 1;
      if (pendingStart.node === pendingEnd.node) {
        addRun({
          textStart: start,
          textEnd: textLength,
          node: pendingStart.node,
          nodeStart: pendingStart.offset,
          nodeEnd: pendingEnd.offset,
          collapsed: true,
        });
      } else {
        addRun({
          textStart: start,
          textEnd: textLength,
          node: pendingStart.node,
          nodeStart: pendingStart.offset,
          nodeEnd: pendingStart.node.length,
          collapsed: true,
        });
        addRun({
          textStart: start,
          textEnd: textLength,
          node: pendingEnd.node,
          nodeStart: 0,
          nodeEnd: pendingEnd.offset,
          collapsed: true,
        });
      }
    }
    pendingStart = undefined;
    pendingEnd = undefined;
    newline = false;
  }

  function walk(node: Node) {
    if (node.nodeType === 3) {
      const textNode = node as Text;
      const value = textNode.data;
      let offset = 0;
      while (offset < value.length) {
        if (isAsciiSpace(value.charCodeAt(offset))) {
          const spaceStart = offset;
          while (
            offset < value.length &&
            isAsciiSpace(value.charCodeAt(offset))
          ) {
            offset++;
          }
          if (!newline && textLength > 0) {
            pendingStart ??= { node: textNode, offset: spaceStart };
            pendingEnd = { node: textNode, offset };
          }
          continue;
        }
        const wordStart = offset;
        while (
          offset < value.length &&
          !isAsciiSpace(value.charCodeAt(offset))
        ) {
          offset++;
        }
        flushSeparator();
        const slice = value.slice(wordStart, offset);
        const start = textLength;
        chunks.push(slice);
        textLength += slice.length;
        addRun({
          textStart: start,
          textEnd: textLength,
          node: textNode,
          nodeStart: wordStart,
          nodeEnd: offset,
        });
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    if (isElementHidden(el)) return;
    const tag = el.tagName.toUpperCase();
    if (/^H[1-4]$/.test(tag)) headings.push(el);
    const block = blockElements.has(tag) || tag === 'BR';
    if (block) boundary();
    for (const child of el.childNodes) walk(child);
    if (block) boundary();
  }

  if (doc.body && !isElementHidden(doc.body)) walk(doc.body);
  return { text: chunks.join(''), runs, nodeRuns, headings };
}

function firstRunIndexAtOrAfter(runs: TextRun[], offset: number): number {
  let low = 0;
  let high = runs.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (runs[mid].textEnd <= offset) low = mid + 1;
    else high = mid;
  }
  return low;
}

function canonicalStartForNode(
  runs: TextRun[],
  offset: number,
): number | undefined {
  if (!runs.length) return undefined;
  for (const run of runs) {
    if (run.nodeEnd > offset) {
      if (offset <= run.nodeStart || run.collapsed) return run.textStart;
      return run.textStart + (offset - run.nodeStart);
    }
  }
  return runs[runs.length - 1].textEnd;
}

function canonicalEndForNode(
  runs: TextRun[],
  offset: number,
): number | undefined {
  if (!runs.length) return undefined;
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (run.nodeStart < offset) {
      if (offset >= run.nodeEnd || run.collapsed) return run.textEnd;
      return run.textStart + (offset - run.nodeStart);
    }
  }
  return runs[0].textStart;
}

export function captureSelectionAnchor(
  doc: Document,
): { quote: TextQuoteAnchor; text: string; section?: string } | null {
  const selection = doc.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const map = buildCanonicalTextMap(doc);
  let start =
    range.startContainer.nodeType === 3
      ? canonicalStartForNode(
          map.nodeRuns.get(range.startContainer as Text) ?? [],
          range.startOffset,
        )
      : undefined;
  let end =
    range.endContainer.nodeType === 3
      ? canonicalEndForNode(
          map.nodeRuns.get(range.endContainer as Text) ?? [],
          range.endOffset,
        )
      : undefined;

  if (start === undefined) {
    const run = map.runs.find(
      (candidate) => range.comparePoint(candidate.node, candidate.nodeEnd) >= 0,
    );
    start = run ? run.textStart : -1;
  }
  if (end === undefined) {
    for (let i = map.runs.length - 1; i >= 0; i--) {
      const candidate = map.runs[i];
      if (range.comparePoint(candidate.node, candidate.nodeStart) <= 0) {
        end = candidate.textEnd;
        break;
      }
    }
    end ??= 0;
  }
  if (start < 0 || end <= start) return null;
  while (start < end && isAsciiSpace(map.text.charCodeAt(start))) start++;
  while (end > start && isAsciiSpace(map.text.charCodeAt(end - 1))) end--;
  if (start === end) return null;
  const exact = map.text.slice(start, end);
  const startRun = map.runs[firstRunIndexAtOrAfter(map.runs, start)];
  const position = startRun?.node;
  let section: string | undefined;
  if (position) {
    for (const heading of map.headings) {
      if (
        !heading.contains(position) &&
        !(heading.compareDocumentPosition(position) & 4)
      )
        break;
      if (heading.textContent?.trim()) {
        section = heading.textContent.trim().replace(/[ \t\r\n\f]+/g, ' ');
      }
    }
  }
  return {
    quote: {
      exact,
      prefix: map.text.slice(Math.max(0, start - 48), start),
      suffix: map.text.slice(end, end + 48),
      start,
      end,
    },
    text: exact.replace(/\n/g, ' '),
    section,
  };
}

export function resolveTextQuoteAnchor(
  text: string,
  quote: TextQuoteAnchor,
): { start: number; end: number } | null {
  if (!quote.exact) return null;
  if (quote.start >= 0 && text.slice(quote.start, quote.end) === quote.exact) {
    return { start: quote.start, end: quote.end };
  }
  let best:
    | { start: number; end: number; context: number; distance: number }
    | undefined;
  let ambiguous = false;
  for (
    let start = text.indexOf(quote.exact);
    start !== -1;
    start = text.indexOf(quote.exact, start + 1)
  ) {
    const end = start + quote.exact.length;
    let before = 0;
    let after = 0;
    while (
      before < quote.prefix.length &&
      text[start - before - 1] === quote.prefix.at(-before - 1)
    )
      before++;
    while (
      after < quote.suffix.length &&
      text[end + after] === quote.suffix[after]
    )
      after++;
    const context = before + after;
    const distance = Math.abs(start - quote.start);
    if (
      !best ||
      context > best.context ||
      (context === best.context && distance < best.distance)
    ) {
      best = { start, end, context, distance };
      ambiguous = false;
    } else if (context === best.context && distance === best.distance) {
      ambiguous = true;
    }
  }
  return best && !ambiguous ? { start: best.start, end: best.end } : null;
}

interface MarkRange {
  id: string;
  start: number;
  end: number;
  color: HighlightColor;
  active?: boolean;
}

export function applyHighlightMarks(
  doc: Document,
  map: CanonicalTextMap,
  ranges: MarkRange[],
): void {
  if (!ranges.length || !map.runs.length) return;
  const nodes = new Map<Text, Map<MarkRange, { start: number; end: number }>>();
  function add(node: Text, range: MarkRange, start: number, end: number) {
    if (end <= start) return;
    let intervals = nodes.get(node);
    if (!intervals) {
      intervals = new Map();
      nodes.set(node, intervals);
    }
    const existing = intervals.get(range);
    intervals.set(range, {
      start: Math.min(start, existing?.start ?? start),
      end: Math.max(end, existing?.end ?? end),
    });
  }
  for (const range of ranges) {
    const rStart = Math.max(0, range.start);
    const rEnd = Math.min(map.text.length, range.end);
    if (rEnd <= rStart) continue;
    for (
      let i = firstRunIndexAtOrAfter(map.runs, rStart);
      i < map.runs.length && map.runs[i].textStart < rEnd;
      i++
    ) {
      const run = map.runs[i];
      const oStart = Math.max(rStart, run.textStart);
      const oEnd = Math.min(rEnd, run.textEnd);
      if (oEnd <= oStart) continue;
      if (run.collapsed) {
        add(run.node, range, run.nodeStart, run.nodeEnd);
      } else {
        add(
          run.node,
          range,
          run.nodeStart + (oStart - run.textStart),
          run.nodeStart + (oEnd - run.textStart),
        );
      }
    }
  }
  for (const [node, intervals] of nodes) {
    const boundaries = [
      ...new Set(
        [...intervals.values()].flatMap(({ start, end }) => [start, end]),
      ),
    ].sort((a, b) => a - b);
    for (let i = boundaries.length - 2; i >= 0; i--) {
      const start = boundaries[i];
      const end = boundaries[i + 1];
      const marks = [...intervals].filter(
        ([, range]) => range.start <= start && range.end >= end,
      );
      if (!marks.length) continue;
      if (end < node.length) node.splitText(end);
      const segment = start > 0 ? node.splitText(start) : node;
      // Nest matching marks so every highlight keeps its own address.
      let child: Node = segment;
      for (const [range] of marks) {
        const mark = doc.createElement('mark');
        mark.setAttribute('data-ziegel-hl', range.id);
        mark.setAttribute('data-ziegel-color', range.color);
        if (range.active) mark.setAttribute('data-ziegel-active', '');
        child.parentNode?.insertBefore(mark, child);
        mark.appendChild(child);
        child = mark;
      }
    }
  }
}

export function clearHighlightMarks(doc: Document): void {
  const parents = new Set<Node>();
  for (const mark of doc.querySelectorAll('mark[data-ziegel-hl]')) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parents.add(parent);
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
  }
  for (const parent of parents) parent.normalize();
}
