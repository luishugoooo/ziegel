import {
  applyEdits,
  collectTypstSyntaxTokens,
  isTypstMemberAccessGap,
  parseTypstCallArguments,
  quoteTypstString,
  type TextEdit,
  type TypstToken,
  unquoteTypstString,
} from '@ziegel/editor/typst/syntax';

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

function resolveWorkspacePath(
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

  const tokens = collectTypstSyntaxTokens(content);
  const oldDir = posixDirname(oldFilePath);
  const newDir = posixDirname(newFilePath);
  const dirChanged = oldDir !== newDir;
  const edits: TextEdit[] = [];

  const maybeRewrite = (tok: TypstToken, requireFileLike = false) => {
    const raw = unquoteTypstString(tok.text);
    if (!raw || raw.startsWith('@') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw))
      return;
    if (requireFileLike && !raw.includes('/') && !/\.csl$/i.test(raw)) return;
    const oldTarget = resolveWorkspacePath(oldFilePath, raw);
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
      const isMethodCall =
        !tok.text.startsWith('#') &&
        prev !== undefined &&
        isTypstMemberAccessGap(content, prev.to, tok.from);
      if (isMethodCall) {
        const isStdBuiltin =
          prev.text === '#std' ||
          (prev.text === 'std' &&
            !(
              i >= 2 &&
              isTypstMemberAccessGap(content, tokens[i - 2].to, prev.from)
            ));
        if (!isStdBuiltin) continue;
      }
      const isBib = tok.text === 'bibliography' || tok.text === '#bibliography';
      const args = parseTypstCallArguments(tokens, i + 1);
      const firstPositional = args.find((arg) => !arg.name);
      if (firstPositional) {
        const argTokens = tokens.slice(
          firstPositional.valueStartIdx,
          firstPositional.endIdx + 1,
        );
        for (const str of extractStringTargets(argTokens, isBib)) {
          maybeRewrite(str);
        }
      }
      if (isBib) {
        let styleArg: (typeof args)[number] | undefined;
        for (const arg of args) {
          if (arg.name === 'style') styleArg = arg;
        }
        if (
          styleArg &&
          styleArg.valueStartIdx === styleArg.endIdx &&
          tokens[styleArg.valueStartIdx].name === 'string'
        ) {
          maybeRewrite(tokens[styleArg.valueStartIdx], true);
        }
      }
    }
  }

  return applyEdits(content, edits);
}
