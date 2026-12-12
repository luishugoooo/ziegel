import { expect, test } from 'bun:test';
import { rankFuzzy } from '../src/renderer/src/lib/fuzzy-search';

test('matches fragments across passage, source and comment in any order', () => {
  const rows = [
    ['Context switching', 'García 2023', 'Compare with motivation section'],
    ['Context switching', 'García 2023', 'Results'],
    ['Motivation section', 'Other 2025'],
  ];
  expect(rankFuzzy(rows, ' motvtn  GARCIA ctxswt ', (row) => row, 100)).toEqual(
    [rows[0]],
  );
  expect(rankFuzzy(rows, 'garcia missing', (row) => row, 100)).toEqual([]);
});

test('prefers a phrase over scattered terms and exact matches over abbreviations before limiting', () => {
  const rows = [
    ...Array<string>(105).fill('locally'),
    'local examples',
    'local',
  ];
  expect(rankFuzzy(rows, 'local', (row) => [row], 2)).toEqual([
    'local',
    'locally',
  ]);
  const phrases = [
    'writing on academic research',
    'academic research and writing',
    'academic writing',
  ];
  expect(rankFuzzy(phrases, 'academic writing', (row) => [row], 1)).toEqual([
    'academic writing',
  ]);
  expect(rankFuzzy(['l o c a l', 'local'], 'local', (row) => [row], 2)).toEqual(
    ['local', 'l o c a l'],
  );
});

test('finds compact matches later in prose and skips widely scattered letters', () => {
  const rows = [`s${' '.repeat(60)}section`, `s${' '.repeat(60)}ctn`];
  expect(rankFuzzy(rows, 'sctn', (row) => [row], 10)).toEqual([rows[0]]);
});

test('an empty query preserves order without scanning the entire project', () => {
  function* rows() {
    yield 'beta';
    yield 'alpha';
    throw new Error('read past display limit');
  }
  expect(rankFuzzy(rows(), '  ', (row) => [row], 2)).toEqual(['beta', 'alpha']);
});
