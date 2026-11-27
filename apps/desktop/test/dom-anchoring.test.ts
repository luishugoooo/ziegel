import { describe, expect, test } from 'bun:test';
import {
  applyHighlightMarks,
  buildCanonicalTextMap,
  captureSelectionAnchor,
  clearHighlightMarks,
  resolveTextQuoteAnchor,
} from '../src/renderer/src/components/reader/dom-anchoring';

// Bun has no DOM. Model the tree operations used by the reader while keeping
// the fixtures independent of browser binaries and test-only packages.
class FixtureNode {
  parentNode?: FixtureNode;
  childNodes: FixtureNode[] = [];
  attributes = new Map<string, string>();

  constructor(
    public tagName: string,
    public data = '',
    children: FixtureNode[] = [],
  ) {
    for (const child of children) this.appendChild(child);
  }

  get nodeType() {
    return this.tagName ? 1 : 3;
  }
  get firstChild() {
    return this.childNodes[0];
  }
  get length() {
    return this.data.length;
  }
  get textContent(): string {
    return (
      this.data || this.childNodes.map((node) => node.textContent).join('')
    );
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  matches(selectors: string) {
    return selectors.split(',').some((selector) => {
      const match = /^([\w-]+)?(?:\[([\w-]+)(?:="([^"]+)")?\])?$/.exec(
        selector,
      );
      if (!match) return false;
      const [, tag, attribute, value] = match;
      return (
        (!tag || tag === this.tagName) &&
        (!attribute ||
          (value === undefined
            ? this.attributes.has(attribute)
            : this.attributes.get(attribute) === value))
      );
    });
  }

  querySelectorAll(selector: string): FixtureNode[] {
    return this.childNodes.flatMap((child) => [
      ...(child.nodeType === 1 && child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  contains(node: FixtureNode): boolean {
    return (
      this === node || this.childNodes.some((child) => child.contains(node))
    );
  }

  compareDocumentPosition(node: FixtureNode) {
    let root: FixtureNode = this;
    while (root.parentNode) root = root.parentNode;
    function flatten(value: FixtureNode): FixtureNode[] {
      return [value, ...value.childNodes.flatMap(flatten)];
    }
    const nodes = flatten(root);
    return nodes.indexOf(this) < nodes.indexOf(node) ? 4 : 2;
  }

  removeChild(child: FixtureNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = undefined;
  }

  insertBefore(child: FixtureNode, before?: FixtureNode) {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(
      before ? this.childNodes.indexOf(before) : this.childNodes.length,
      0,
      child,
    );
    child.parentNode = this;
  }

  appendChild(child: FixtureNode) {
    this.insertBefore(child);
  }

  splitText(index: number) {
    const remainder = new FixtureNode('', this.data.slice(index));
    this.data = this.data.slice(0, index);
    const parent = this.parentNode;
    parent?.insertBefore(
      remainder,
      parent.childNodes[parent.childNodes.indexOf(this) + 1],
    );
    return remainder;
  }

  normalize() {
    let previous: FixtureNode | undefined;
    for (const child of [...this.childNodes]) {
      if (child.nodeType === 3 && previous?.nodeType === 3) {
        previous.data += child.data;
        this.removeChild(child);
      } else {
        child.normalize();
        previous = child;
      }
    }
  }
}

function fixture() {
  const text = (value: string) => new FixtureNode('', value);
  const element = (tag: string, ...children: FixtureNode[]) =>
    new FixtureNode(tag, '', children);
  const start = text('Second: a ');
  const end = text('shared passage');
  const hidden = element('aside', text('Hidden text'));
  hidden.setAttribute('hidden', '');
  const body = element(
    'body',
    element('h2', text('First heading')),
    element('p', text('First: a \t'), element('em', text('shared passage'))),
    hidden,
    element('h2', text('Second heading')),
    element(
      'p',
      start,
      element('em', end),
      element('br'),
      element('code', text('Context.')),
    ),
  );
  const doc = {
    body,
    createElement: (tag: string) => element(tag),
    querySelectorAll: (selector: string) => body.querySelectorAll(selector),
    getSelection: () => ({
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => ({
        startContainer: start,
        startOffset: 'Second: '.length,
        endContainer: end,
        endOffset: end.length,
      }),
    }),
  } as unknown as Document;
  return { doc, body };
}

describe('DOM highlight anchors', () => {
  test('captures the second occurrence across inline nodes and resolves it after offsets shift', () => {
    const { doc } = fixture();
    const map = buildCanonicalTextMap(doc);
    expect(map.text).toBe(
      'First heading\nFirst: a shared passage\nSecond heading\nSecond: a shared passage\nContext.',
    );
    const selection = captureSelectionAnchor(doc);
    expect(selection?.section).toBe('Second heading');
    expect(selection?.text).toBe('a shared passage');
    if (!selection) throw new Error('Expected a captured selection');
    const start = map.text.lastIndexOf(selection.text);
    expect(selection.quote.start).toBe(start);
    expect(resolveTextQuoteAnchor(map.text, selection.quote)).toEqual({
      start,
      end: start + selection.text.length,
    });
    const shifted = `An inserted introduction.\n${map.text}`;
    expect(resolveTextQuoteAnchor(shifted, selection.quote)?.start).toBe(
      shifted.lastIndexOf(selection.text),
    );
  });

  test('leaves an ungrounded tie unresolved', () => {
    expect(
      resolveTextQuoteAnchor('test    test', {
        exact: 'test',
        prefix: 'unknown',
        suffix: 'unknown',
        start: 4,
        end: 8,
      }),
    ).toBeNull();
  });

  test('wraps overlapping ranges across element boundaries and restores the original text', () => {
    const { doc, body } = fixture();
    const map = buildCanonicalTextMap(doc);
    const originalText = body.textContent;
    const start = map.text.lastIndexOf('a shared passage');
    applyHighlightMarks(doc, map, [
      {
        id: 'outer',
        color: 'amber',
        start,
        end: start + 'a shared passage'.length,
      },
      {
        id: 'crossing',
        color: 'sage',
        start: start + 2,
        end: start + 'a shared passage\nContext'.length,
      },
    ]);
    const marks = body.querySelectorAll('mark[data-ziegel-hl]');
    expect(
      marks
        .filter((mark) => mark.attributes.get('data-ziegel-hl') === 'outer')
        .map((mark) => mark.textContent)
        .join(''),
    ).toBe('a shared passage');
    expect(
      marks
        .filter((mark) => mark.attributes.get('data-ziegel-hl') === 'crossing')
        .map((mark) => mark.textContent)
        .join(''),
    ).toBe('shared passageContext');
    expect(body.querySelectorAll('em')[1].querySelectorAll('mark').length).toBe(
      2,
    );
    expect(buildCanonicalTextMap(doc).text).toBe(map.text);
    clearHighlightMarks(doc);
    expect(body.querySelectorAll('mark')).toEqual([]);
    expect(body.textContent).toBe(originalText);
  });
});
