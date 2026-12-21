import { describe, expect, test } from 'bun:test';
import {
  rewriteMarkdownCitations,
  rewriteTypstCitations,
} from '../src/shared/citation-rewrite';

describe('rewriteMarkdownCitations', () => {
  test('rewrites standalone, parenthetical, bracketed, and punctuated citations', () => {
    const input =
      'See @dup2024, (@dup2024), [@dup2024; @other2024], and @dup2024.\n\n*Smith · @dup2024*\n';
    expect(rewriteMarkdownCitations(input, 'dup2024', 'keep2024')).toBe(
      'See @keep2024, (@keep2024), [@keep2024; @other2024], and @keep2024.\n\n*Smith · @keep2024*\n',
    );
  });

  test('does not rewrite emails, escaped citations, prefix matches, code, links, or math', () => {
    const input = [
      'Email user@dup2024 and double @@dup2024 and escaped \\@dup2024.',
      'Longer keys @dup2024a, @dup2024-2, @dup2024.extra, and @dup2024/sub stay.',
      'Inline code `@dup2024` and math $@dup2024$ stay.',
      'Link [author](https://example.com/@dup2024) stays.',
      '```md',
      '@dup2024',
      '```',
      'Real citation: @dup2024!',
    ].join('\n');

    expect(rewriteMarkdownCitations(input, 'dup2024', 'keep2024')).toBe(
      [
        'Email user@dup2024 and double @@dup2024 and escaped \\@dup2024.',
        'Longer keys @dup2024a, @dup2024-2, @dup2024.extra, and @dup2024/sub stay.',
        'Inline code `@dup2024` and math $@dup2024$ stay.',
        'Link [author](https://example.com/@dup2024) stays.',
        '```md',
        '@dup2024',
        '```',
        'Real citation: @keep2024!',
      ].join('\n'),
    );
  });

  test('supports keys containing punctuation and is a no-op for equal keys', () => {
    const input = 'Compare @smith:2024-a. and @smith:2024-a-extra.';
    expect(rewriteMarkdownCitations(input, 'smith:2024-a', 'smith_2024')).toBe(
      'Compare @smith_2024. and @smith:2024-a-extra.',
    );
    expect(rewriteMarkdownCitations(input, 'dup2024', 'dup2024')).toBe(input);
  });
});

describe('rewriteTypstCitations', () => {
  test('rewrites shorthand @key, supplements, #cite(<key>), #cite(label("key")), #ref, and nested content', () => {
    const input = [
      'As shown by @dup2024 and @dup2024[p. 12], compare @dup2024a.',
      'Explicit #cite(<dup2024>) and #cite(<dup2024>, form: "prose", supplement: [see @dup2024]).',
      'Multiline #cite(\n  /* old key */\n  <dup2024>,\n) and #cite(label("dup2024")).',
      'Code block #{ cite(<dup2024>); std.cite(label("dup2024")); ref(<dup2024>) }.',
      '#footnote[Also discussed in @dup2024 and #cite(<dup2024>).]',
    ].join('\n');

    expect(rewriteTypstCitations(input, 'dup2024', 'keep2024')).toBe(
      [
        'As shown by @keep2024 and @keep2024[p. 12], compare @dup2024a.',
        'Explicit #cite(<keep2024>) and #cite(<keep2024>, form: "prose", supplement: [see @keep2024]).',
        'Multiline #cite(\n  /* old key */\n  <keep2024>,\n) and #cite(label("keep2024")).',
        'Code block #{ cite(<keep2024>); std.cite(label("keep2024")); ref(<keep2024>) }.',
        '#footnote[Also discussed in @keep2024 and #cite(<keep2024>).]',
      ].join('\n'),
    );
  });

  test('skips comments, raw blocks, code strings, math, escapes, and non-citation label queries', () => {
    const input = [
      '// @dup2024 #cite(<dup2024>)',
      '/* @dup2024 #cite(<dup2024>) */',
      '`@dup2024` and ```typ\n#cite(<dup2024>)\n```',
      '#let text = "@dup2024"',
      '$@dup2024$ and \\@dup2024',
      '#context query(<dup2024>)',
      'Actual citation: @dup2024.',
    ].join('\n');

    expect(rewriteTypstCitations(input, 'dup2024', 'keep2024')).toBe(
      [
        '// @dup2024 #cite(<dup2024>)',
        '/* @dup2024 #cite(<dup2024>) */',
        '`@dup2024` and ```typ\n#cite(<dup2024>)\n```',
        '#let text = "@dup2024"',
        '$@dup2024$ and \\@dup2024',
        '#context query(<dup2024>)',
        'Actual citation: @keep2024.',
      ].join('\n'),
    );
  });

  test('finds the positional key after named arguments and preserves their values', () => {
    const input = [
      '#cite(supplement: [p. 7 (see #emph[figures, too]], <dup2024>)',
      '#ref(form: "normal", supplement: [p. 7], label("dup2024"))',
      '#cite(supplement: [#repr((<dup2024>, label("dup2024")))], /* key */ label("dup2024"))',
      '#ref(supplement: it => [#repr(<dup2024>)], <dup2024>)',
      '#cite(supplement: [#cite(<dup2024>)], <dup2024>)',
      '#cite(supplement: label("dup2024"), <other>)',
      '#cite(supplement: <dup2024>)',
      '#cite(supplement: [p. 7], <other>, <dup2024>)',
      '#cite(supplement: [p. 7], label("dup2024") + suffix)',
    ].join('\n');

    expect(rewriteTypstCitations(input, 'dup2024', 'keep2024')).toBe(
      [
        '#cite(supplement: [p. 7 (see #emph[figures, too]], <keep2024>)',
        '#ref(form: "normal", supplement: [p. 7], label("keep2024"))',
        '#cite(supplement: [#repr((<dup2024>, label("dup2024")))], /* key */ label("keep2024"))',
        '#ref(supplement: it => [#repr(<dup2024>)], <keep2024>)',
        '#cite(supplement: [#cite(<keep2024>)], <keep2024>)',
        '#cite(supplement: label("dup2024"), <other>)',
        '#cite(supplement: <dup2024>)',
        '#cite(supplement: [p. 7], <other>, <dup2024>)',
        '#cite(supplement: [p. 7], label("dup2024") + suffix)',
      ].join('\n'),
    );
  });

  test('preserves local label cross-references while still rewriting explicit #cite calls', () => {
    const input = [
      '= Background <dup2024>',
      'See @dup2024 and #ref(supplement: none, <dup2024>) above, and #cite(supplement: [p. 7], <dup2024>) in the bibliography.',
    ].join('\n');

    expect(rewriteTypstCitations(input, 'dup2024', 'keep2024')).toBe(
      [
        '= Background <dup2024>',
        'See @dup2024 and #ref(supplement: none, <dup2024>) above, and #cite(supplement: [p. 7], <keep2024>) in the bibliography.',
      ].join('\n'),
    );
  });

  test('preserves nested supplements, raw brackets and adjacent prose', () => {
    expect(
      rewriteTypstCitations(
        '@dup[see [p. 4] and `]` @dup[5]] @dup [text] @dup[unfinished',
        'dup',
        'new-',
      ),
    ).toBe(
      '#ref(<new->, supplement: [see [p. 4] and `]` #ref(<new->, supplement: [5])]) #ref(<new->) [text] #ref(<new->)[unfinished',
    );
  });

  test('handles supplements inside and containing emphasis without scanning past the closing bracket', () => {
    expect(
      rewriteTypstCitations(
        '_see @dup[p. 4]_ and #footnote[later]',
        'dup',
        'new-',
      ),
    ).toBe('_see #ref(<new->, supplement: [p. 4])_ and #footnote[later]');
    expect(
      rewriteTypstCitations('*see @dup[p. 4]* and [note]', 'dup', 'new-'),
    ).toBe('*see #ref(<new->, supplement: [p. 4])* and [note]');
    expect(
      rewriteTypstCitations('_*see @dup[p. 4]*_ and [note]', 'dup', 'new-'),
    ).toBe('_*see #ref(<new->, supplement: [p. 4])*_ and [note]');
    expect(
      rewriteTypstCitations('@dup[*p. 4]* and *next*', 'dup', 'new-'),
    ).toBe('#ref(<new->, supplement: [*p. 4])* and *next*');
    expect(rewriteTypstCitations('2*x + *see @dup[p. 4]*', 'dup', 'new-')).toBe(
      '2*x + *see #ref(<new->, supplement: [p. 4])*',
    );
    expect(
      rewriteTypstCitations('@dup[*a _b *c [d*] e_ f*]', 'dup', 'new-'),
    ).toBe('#ref(<new->, supplement: [*a _b *c [d*] e_ f*])');
  });

  test('falls back to #ref(<toKey>) when target citekey ends with punctuation invalid in shorthand @ref', () => {
    const input = 'See @dup2024[p. 4] and #cite(<dup2024>).';
    expect(rewriteTypstCitations(input, 'dup2024', 'smith2024-')).toBe(
      'See #ref(<smith2024->, supplement: [p. 4]) and #cite(<smith2024->).',
    );
  });
});

test('only rewrites exact citation keys in groups and preserves literal Markdown contexts', () => {
  const fixed =
    '[@old-] [[@old]] [@old](https://a) ![@old](pic) [text][@old] [@old][ref]';
  expect(
    rewriteMarkdownCitations(
      `${fixed} [@old, pp. 1–3; @other; @old]`,
      'old',
      'new',
    ),
  ).toBe(`${fixed} [@new, pp. 1–3; @other; @new]`);
});
