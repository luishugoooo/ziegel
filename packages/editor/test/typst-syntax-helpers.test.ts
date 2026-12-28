import { describe, expect, test } from 'bun:test';
import {
  applyEdits,
  collectTypstSyntaxTokens,
  isTypstMemberAccessGap,
  parseTypstCallArguments,
  quoteTypstString,
  unquoteTypstString,
} from '@ziegel/editor/typst/syntax';

describe('consolidated Typst syntax helpers', () => {
  test('unquotes and quotes Typst string literals including escape sequences', () => {
    expect(unquoteTypstString('"hello"')).toBe('hello');
    expect(unquoteTypstString('"a\\"b\\\\c\\nd\\re\\tf"')).toBe(
      'a"b\\c\nd\re\tf',
    );
    expect(unquoteTypstString('"caf\\u{e9} \\u{1F600}"')).toBe('café 😀');
    expect(unquoteTypstString('unquoted')).toBeNull();
    expect(unquoteTypstString('"unterminated\\')).toBeNull();
    expect(unquoteTypstString('"bad \\u{123"')).toBeNull();

    const tricky = 'path/"with"\\slash\nline2';
    expect(unquoteTypstString(quoteTypstString(tricky))).toBe(tricky);
  });

  test('applies sorted non-overlapping text edits cleanly', () => {
    expect(applyEdits('hello world', [])).toBe('hello world');
    expect(
      applyEdits('hello world', [
        { from: 6, to: 11, insert: 'typst' },
        { from: 0, to: 5, insert: 'hi' },
      ]),
    ).toBe('hi typst');
    // Overlapping edit after an earlier replacement is skipped.
    expect(
      applyEdits('abcdef', [
        { from: 1, to: 4, insert: 'X' },
        { from: 2, to: 5, insert: 'Y' },
      ]),
    ).toBe('aXef');
  });

  test('parses positional and named call arguments with nested delimiters', () => {
    const source =
      '#cite(supplement: [p. 7 (see #emph[a, b])], <key>, form: "prose",)';
    const tokens = collectTypstSyntaxTokens(source);
    const openIdx = tokens.findIndex((tok) => tok.text === '(');
    const args = parseTypstCallArguments(tokens, openIdx);
    expect(args.map((arg) => arg.name ?? null)).toEqual([
      'supplement',
      null,
      'form',
    ]);
    expect(source.slice(args[0].from, args[0].to)).toBe(
      '[p. 7 (see #emph[a, b])]',
    );
    expect(source.slice(args[1].from, args[1].to)).toBe('<key>');
    expect(source.slice(args[2].from, args[2].to)).toBe('"prose"');

    // Unclosed calls return an empty list safely.
    const unclosed = collectTypstSyntaxTokens('#cite(<key>');
    expect(
      parseTypstCallArguments(
        unclosed,
        unclosed.findIndex((tok) => tok.text === '('),
      ),
    ).toEqual([]);
  });

  test('detects member-access dot gaps across whitespace, newlines, and nested comments', () => {
    for (const gap of [
      '.',
      ' .',
      '\n  .',
      '/* c */.',
      ' /* outer /* inner */ */ . /* after */ ',
      ' // comment\n  .',
    ]) {
      expect(isTypstMemberAccessGap(gap, 0, gap.length)).toBe(true);
    }
    for (const nonGap of ['', '  ', '..', '/* unclosed', '.x', ' + .']) {
      expect(isTypstMemberAccessGap(nonGap, 0, nonGap.length)).toBe(false);
    }
  });
});
