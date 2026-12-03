import { describe, expect, test } from 'bun:test';
import { buildSavedSourceHref } from '../src/deep-link';

describe('extension saved-source deep link', () => {
  test('builds source deep links when both source ID and response project ID are present', () => {
    expect(buildSavedSourceHref('src-42', 'proj-7')).toBe(
      'ziegel://source/src-42?project=proj-7',
    );
    expect(buildSavedSourceHref('src / 1', 'proj (a)')).toBe(
      'ziegel://source/src%20%2F%201?project=proj%20%28a%29',
    );
  });

  test('falls back to bare ziegel:// when project ID (older desktop) or source ID is missing', () => {
    expect(buildSavedSourceHref('src-42')).toBe('ziegel://');
    expect(buildSavedSourceHref('src-42', '   ')).toBe('ziegel://');
    expect(buildSavedSourceHref(undefined, 'proj-7')).toBe('ziegel://');
    expect(buildSavedSourceHref('   ', 'proj-7')).toBe('ziegel://');
  });
});
