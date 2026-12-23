import { typstLanguage } from '@ziegel/editor/typst/syntax';

function posixDirname(path: string): string {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '' : path.slice(0, index);
}

function posixRelative(fromDir: string, toPath: string): string {
  const fromParts = fromDir ? fromDir.split('/').filter(Boolean) : [];
  const toParts = toPath.split('/').filter(Boolean);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const up = Array.from({ length: fromParts.length - common }, () => '..');
  return [...up, ...toParts.slice(common)].join('/') || '.';
}

interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

interface TypstToken {
  name: string;
  from: number;
  to: number;
  text: string;
}

const PATH_CALLS = new Set([
  'image',
  '#image',
  'bibliography',
  '#bibliography',
  'read',
  '#read',
  'csv',
  '#csv',
  'json',
  '#json',
  'yaml',
  '#yaml',
  'toml',
  '#toml',
  'xml',
  '#xml',
  'cbor',
  '#cbor',
]);

function applyEdits(text: string, edits: readonly TextEdit[]): string {
  if (!edits.length) return text;
  const sorted = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
  let cursor = 0;
  let result = '';
  for (const edit of sorted) {
    if (edit.from < cursor) continue;
    result += text.slice(cursor, edit.from) + edit.insert;
    cursor = edit.to;
  }
  return result + text.slice(cursor);
}

function unquoteTypstString(raw: string): string | null {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return null;
  let out = '';
  for (let i = 1; i < raw.length - 1; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) return null;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'u' && raw[i + 1] === '{') {
      const close = raw.indexOf('}', i + 2);
      if (close < 0) return null;
      const codePoint = Number.parseInt(raw.slice(i + 2, close), 16);
      if (!Number.isFinite(codePoint)) return null;
      out += String.fromCodePoint(codePoint);
      i = close;
    } else {
      out += next;
    }
  }
  return out;
}

function quoteTypstString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function remapMovedPath(
  candidate: string,
  fromPath: string,
  toPath: string,
): string | null {
  if (candidate === fromPath) return toPath;
  if (candidate.startsWith(`${fromPath}/`))
    return `${toPath}${candidate.slice(fromPath.length)}`;
  return null;
}

function resolveProjectPath(
  baseFile: string,
  rawTarget: string,
): string | null {
  const normalized = rawTarget.replace(/\\/g, '/');
  const rootAnchored = normalized.startsWith('/');
  const parts = rootAnchored
    ? []
    : posixDirname(baseFile).split('/').filter(Boolean);
  for (const segment of normalized.replace(/^\/+/, '').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.length ? parts.join('/') : null;
}

function collectCallArgs(
  tokens: readonly TypstToken[],
  start: number,
): { positional: TypstToken[][]; named: Map<string, TypstToken[]> } {
  const positional: TypstToken[][] = [];
  const named = new Map<string, TypstToken[]>();
  let depth = 0;
  let argStart = start;

  const commit = (end: number) => {
    const slice = tokens.slice(argStart, end);
    if (!slice.length) return;
    if (
      slice.length >= 3 &&
      slice[0].name === 'variableName' &&
      slice[1].text === ':'
    ) {
      named.set(slice[0].text, slice.slice(2));
    } else {
      positional.push(slice);
    }
  };

  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (
      depth === 0 &&
      ((token.name === 'punctuation' && token.text === ',') ||
        (token.name === 'punctuation_bracket' && token.text === ')'))
    ) {
      commit(i);
      if (token.text === ')') break;
      argStart = i + 1;
    } else if (
      token.name === 'punctuation_bracket' ||
      token.name === 'punctuation_operator'
    ) {
      if ('([{'.includes(token.text)) depth++;
      else if (')]}'.includes(token.text)) depth--;
    }
  }
  return { positional, named };
}

function extractStringTargets(
  argTokens: readonly TypstToken[],
  allowTuple: boolean,
): TypstToken[] {
  if (argTokens.length === 1 && argTokens[0].name === 'string') {
    return [argTokens[0]];
  }
  if (
    !allowTuple ||
    argTokens.length < 3 ||
    argTokens[0].text !== '(' ||
    argTokens.at(-1)?.text !== ')'
  ) {
    return [];
  }
  const strings: TypstToken[] = [];
  let expectString = true;
  for (let i = 1; i < argTokens.length - 1; i++) {
    const tok = argTokens[i];
    if (expectString) {
      if (tok.name !== 'string') return [];
      strings.push(tok);
      expectString = false;
    } else if (tok.name === 'punctuation' && tok.text === ',') {
      expectString = true;
    } else {
      return [];
    }
  }
  return strings;
}

/**
 * Rewrite relative and root-anchored local file paths inside a Typst file
 * (`#import`, `#include`, `#image`, `#bibliography`, and data loaders) when
 * `fromPath` moves to `toPath`.
 */
export function rewriteTypstMovedPaths(
  content: string,
  oldFilePath: string,
  newFilePath: string,
  fromPath: string,
  toPath: string,
): string {
  if (fromPath === toPath) return content;

  const tokens: TypstToken[] = [];
  typstLanguage.parser.parse(content).iterate({
    enter(node) {
      if (node.name === 'Document' || node.from === node.to) return;
      if (node.name === 'lineComment' || node.name === 'blockComment') return;
      tokens.push({
        name: node.name,
        from: node.from,
        to: node.to,
        text: content.slice(node.from, node.to),
      });
    },
  });

  const oldDir = posixDirname(oldFilePath);
  const newDir = posixDirname(newFilePath);
  const dirChanged = oldDir !== newDir;
  const edits: TextEdit[] = [];

  const maybeRewrite = (tok: TypstToken, requireFileLike = false) => {
    const raw = unquoteTypstString(tok.text);
    if (!raw || raw.startsWith('@') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw))
      return;
    if (requireFileLike && !raw.includes('/') && !/\.csl$/i.test(raw)) return;
    const oldTarget = resolveProjectPath(oldFilePath, raw);
    if (!oldTarget) return;
    const newTarget = remapMovedPath(oldTarget, fromPath, toPath) ?? oldTarget;
    const targetMoved = newTarget !== oldTarget;
    if (!targetMoved && !dirChanged) return;

    let nextRaw: string;
    if (raw.startsWith('/')) {
      if (!targetMoved) return;
      nextRaw = `/${newTarget}`;
    } else {
      let rel = posixRelative(newDir, newTarget);
      if (raw.startsWith('./') && !rel.startsWith('.')) rel = `./${rel}`;
      nextRaw = rel;
    }
    if (nextRaw === raw) return;
    edits.push({
      from: tok.from,
      to: tok.to,
      insert: quoteTypstString(nextRaw),
    });
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (
      tok.name === 'keyword' &&
      (tok.text === '#import' ||
        tok.text === 'import' ||
        tok.text === '#include' ||
        tok.text === 'include')
    ) {
      const next = tokens[i + 1];
      if (next?.name === 'string') maybeRewrite(next);
      continue;
    }
    if (
      tok.name === 'variableName.function' &&
      PATH_CALLS.has(tok.text) &&
      tokens[i + 1]?.text === '('
    ) {
      const prev = tokens[i - 1];
      if (
        prev &&
        content.slice(prev.to, tok.from) === '.' &&
        prev.text !== 'std' &&
        prev.text !== '#std'
      ) {
        continue;
      }
      const isBib = tok.text === 'bibliography' || tok.text === '#bibliography';
      const { positional, named } = collectCallArgs(tokens, i + 2);
      if (positional[0]) {
        for (const str of extractStringTargets(positional[0], isBib)) {
          maybeRewrite(str);
        }
      }
      if (isBib) {
        const styleArg = named.get('style');
        if (styleArg?.length === 1 && styleArg[0].name === 'string') {
          maybeRewrite(styleArg[0], true);
        }
      }
    }
  }

  return applyEdits(content, edits);
}
