import { describe, expect, it } from 'bun:test';
import {
  findNext,
  findPrevious,
  replaceNext,
  SearchQuery,
  setSearchQuery,
} from '@codemirror/search';
import {
  EditorState,
  type StateEffect,
  type TransactionSpec,
} from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

import { editorSearch } from '../src/core/editor';

interface ScrollTargetValue {
  range: { anchor: number; head: number };
  y: string;
}

function createSearchView(doc: string, anchor = 0) {
  let state = EditorState.create({
    doc,
    selection: { anchor },
    extensions: [editorSearch()],
  });
  let lastEffects: readonly StateEffect<unknown>[] = [];
  const view = {
    get state() {
      return state;
    },
    plugin() {
      return null;
    },
    dispatch(spec: TransactionSpec) {
      const tr = state.update(spec);
      lastEffects = tr.effects;
      state = tr.state;
    },
  } as unknown as EditorView;
  return {
    view,
    scrollTarget() {
      for (const effect of lastEffects) {
        const value = effect.value as Partial<ScrollTargetValue> | undefined;
        if (
          value &&
          typeof value === 'object' &&
          'y' in value &&
          'range' in value
        ) {
          return value as ScrollTargetValue;
        }
      }
      return undefined;
    },
  };
}

describe('editorSearch', () => {
  it('centers matches in the editor on findNext, findPrevious, and replaceNext', () => {
    const doc = 'alpha\n\nneedle one\n\nneedle two\n\nomega';
    const firstFrom = doc.indexOf('needle one');
    const secondFrom = doc.indexOf('needle two');
    const harness = createSearchView(doc);
    harness.view.dispatch({
      effects: setSearchQuery.of(
        new SearchQuery({ search: 'needle', replace: 'target' }),
      ),
    });

    expect(findNext(harness.view)).toBe(true);
    expect(harness.scrollTarget()).toMatchObject({
      y: 'center',
      range: { anchor: firstFrom, head: firstFrom + 'needle'.length },
    });

    expect(findNext(harness.view)).toBe(true);
    expect(harness.scrollTarget()).toMatchObject({
      y: 'center',
      range: { anchor: secondFrom, head: secondFrom + 'needle'.length },
    });

    expect(findPrevious(harness.view)).toBe(true);
    expect(harness.scrollTarget()).toMatchObject({
      y: 'center',
      range: { anchor: firstFrom, head: firstFrom + 'needle'.length },
    });

    expect(replaceNext(harness.view)).toBe(true);
    expect(harness.scrollTarget()).toMatchObject({
      y: 'center',
      range: { anchor: secondFrom, head: secondFrom + 'needle'.length },
    });
  });
});
