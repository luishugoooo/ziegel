import { describe, expect, test } from 'bun:test';
import {
  firstEnabledPaletteIndex,
  resolvePaletteSelection,
  type SelectablePaletteItem,
} from '../src/renderer/src/components/layout/command-palette-model';

describe('CommandPalette selection model', () => {
  test('skips disabled billing-paused items when choosing initial selection', () => {
    const items: SelectablePaletteItem[] = [
      { value: 'remote-project:paused-1', disabled: true },
      { value: 'remote-project:paused-2', disabled: true },
      { value: 'remote-project:active-1', disabled: false },
      { value: 'source:s1' },
    ];

    expect(firstEnabledPaletteIndex(items)).toBe(2);
    expect(
      resolvePaletteSelection(items, '', {
        searchChanged: true,
        userNavigated: false,
      }),
    ).toBe('remote-project:active-1');
  });

  test('returns -1 and empty value when all items are disabled or empty', () => {
    const allDisabled: SelectablePaletteItem[] = [
      { value: 'remote-project:paused-1', disabled: true },
      { value: 'remote-project:paused-2', disabled: true },
    ];

    expect(firstEnabledPaletteIndex(allDisabled)).toBe(-1);
    expect(firstEnabledPaletteIndex([])).toBe(-1);
    expect(
      resolvePaletteSelection(allDisabled, 'remote-project:paused-1', {
        searchChanged: false,
        userNavigated: true,
      }),
    ).toBe('');
    expect(
      resolvePaletteSelection([], '', {
        searchChanged: true,
        userNavigated: false,
      }),
    ).toBe('');
  });

  test('preserves user navigation only while the selected item remains enabled', () => {
    const items: SelectablePaletteItem[] = [
      { value: 'remote-project:paused-1', disabled: true },
      { value: 'source:s1' },
      { value: 'note:notes/a.md' },
    ];

    // Preserves valid enabled selection when search has not changed.
    expect(
      resolvePaletteSelection(items, 'note:notes/a.md', {
        searchChanged: false,
        userNavigated: true,
      }),
    ).toBe('note:notes/a.md');

    // Resets to first enabled item when search changes even if user navigated before.
    expect(
      resolvePaletteSelection(items, 'note:notes/a.md', {
        searchChanged: true,
        userNavigated: true,
      }),
    ).toBe('source:s1');

    // Falls back to first enabled item if the selected item becomes disabled.
    const becameDisabled: SelectablePaletteItem[] = [
      { value: 'remote-project:paused-1', disabled: true },
      { value: 'source:s1' },
      { value: 'note:notes/a.md', disabled: true },
    ];
    expect(
      resolvePaletteSelection(becameDisabled, 'note:notes/a.md', {
        searchChanged: false,
        userNavigated: true,
      }),
    ).toBe('source:s1');
  });
});
