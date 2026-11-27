import {
  type Atrule,
  type Block,
  type CssNode,
  type Declaration,
  type DeclarationList,
  generate,
  parse,
  type Rule,
  type StyleSheet,
  walk,
} from 'css-tree';

const safeFunctions = new Set(
  'calc min max clamp var rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix linear-gradient radial-gradient conic-gradient repeating-linear-gradient repeating-radial-gradient repeating-conic-gradient translate translatex translatey scale scalex scaley rotate skew matrix cubic-bezier steps repeat minmax fit-content counter counters attr local format tech'.split(
    ' ',
  ),
);
const nestedAtRules = new Set([
  'media',
  'supports',
  'layer',
  'container',
  'scope',
  'starting-style',
]);
const keyframeAtRules = new Set(['keyframes', '-webkit-keyframes']);
const nonFixedPositions = new Set(['static', 'relative', 'absolute']);
const fontDataUrl =
  /^data:(?:font\/(?:woff2?|ttf|otf)|application\/font-woff);base64,[a-z\d+/]+={0,2}$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: Reject control characters in CSS tokens.
const controlChars = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u;

type ResourceResolver = (href: string) => string | undefined;

export function isRasterDataUrl(value: string): boolean {
  const match =
    /^data:image\/(png|jpe?g|gif|webp|avif);base64,([a-z\d+/]+={0,2})$/i.exec(
      value,
    );
  if (!match || match[2].length % 4 !== 0) return false;
  const header = Buffer.from(match[2].slice(0, 32), 'base64');
  switch (match[1].toLowerCase()) {
    case 'png':
      return header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'jpg':
    case 'jpeg':
      return header.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'gif':
      return /^GIF8[79]a$/.test(header.toString('ascii', 0, 6));
    case 'webp':
      return (
        header.toString('ascii', 0, 4) === 'RIFF' &&
        header.toString('ascii', 8, 12) === 'WEBP'
      );
    case 'avif':
      return (
        header.toString('ascii', 4, 12) === 'ftypavif' ||
        header.toString('ascii', 4, 12) === 'ftypavis'
      );
    default:
      return false;
  }
}

function resolveSafeUrl(
  rawHref: string,
  resolve: ResourceResolver | undefined,
  fontFace: boolean,
): string | undefined {
  const href = rawHref.trim();
  if (!href || controlChars.test(href)) return undefined;
  const resource = /^data:/i.test(href)
    ? href
    : /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(href)
      ? undefined
      : resolve?.(href);
  if (
    !resource ||
    !(fontFace ? fontDataUrl.test(resource) : isRasterDataUrl(resource))
  ) {
    return undefined;
  }
  return resource;
}

function isSafePrelude(node: CssNode | null): boolean {
  if (!node) return true;
  if (node.type === 'Raw') return false;
  let safe = true;
  walk(node, (child) => {
    if (!safe) return;
    if (child.type === 'Raw' || child.type === 'Url') {
      safe = false;
    } else if (
      child.type === 'Function' &&
      !safeFunctions.has(child.name.toLowerCase())
    ) {
      safe = false;
    } else if (
      child.type === 'String' &&
      (child.value.includes('<') || controlChars.test(child.value))
    ) {
      safe = false;
    }
  });
  return safe;
}

function isAllowedPosition(declaration: Declaration): boolean {
  if (declaration.value.type !== 'Value') return false;
  const tokens = declaration.value.children
    .toArray()
    .filter((node) => node.type !== 'WhiteSpace');
  return (
    tokens.length === 1 &&
    tokens[0].type === 'Identifier' &&
    nonFixedPositions.has(tokens[0].name.toLowerCase())
  );
}

function sanitizeDeclaration(
  declaration: Declaration,
  resolve: ResourceResolver | undefined,
  fontFace: boolean,
): boolean {
  const name = declaration.property.trim().toLowerCase();
  if (
    !/^(?:--)?[a-z][a-z0-9-]*$/.test(name) ||
    name === 'behavior' ||
    name === '-moz-binding' ||
    declaration.value.type !== 'Value' ||
    declaration.value.children.isEmpty
  ) {
    return false;
  }
  // Position accepts variables and CSS-wide values. Keep only explicit nonfixed values.
  if (name === 'position' && !isAllowedPosition(declaration)) return false;

  let valid = true;
  walk(declaration.value, (node) => {
    if (!valid) return;
    if (node.type === 'Raw') {
      valid = false;
    } else if (
      node.type === 'Function' &&
      !safeFunctions.has(node.name.toLowerCase())
    ) {
      valid = false;
    } else if (
      node.type === 'String' &&
      (node.value.includes('<') || controlChars.test(node.value))
    ) {
      valid = false;
    } else if (node.type === 'Url') {
      const resource = resolveSafeUrl(node.value, resolve, fontFace);
      if (!resource) {
        valid = false;
      } else {
        node.value = resource;
      }
    }
  });
  return valid;
}

function sanitizeBlock(
  block: Block,
  resolve: ResourceResolver | undefined,
  fontFace: boolean,
  depth: number,
): boolean {
  if (depth > 16) return false;
  block.children.forEach((node, item) => {
    const keep =
      node.type === 'Declaration'
        ? sanitizeDeclaration(node, resolve, fontFace)
        : !fontFace && node.type === 'Rule'
          ? sanitizeRule(node, resolve, depth + 1)
          : !fontFace && node.type === 'Atrule'
            ? sanitizeAtrule(node, resolve, depth + 1)
            : false;
    if (!keep) block.children.remove(item);
  });
  return !block.children.isEmpty;
}

function sanitizeRule(
  rule: Rule,
  resolve: ResourceResolver | undefined,
  depth: number,
): boolean {
  if (!isSafePrelude(rule.prelude)) return false;
  return sanitizeBlock(rule.block, resolve, false, depth);
}

function hasFontSrcUrl(block: Block): boolean {
  let found = false;
  block.children.forEach((node) => {
    if (
      found ||
      node.type !== 'Declaration' ||
      node.property.trim().toLowerCase() !== 'src'
    )
      return;
    walk(node.value, {
      visit: 'Url',
      enter() {
        found = true;
      },
    });
  });
  return found;
}

function sanitizeAtrule(
  atrule: Atrule,
  resolve: ResourceResolver | undefined,
  depth: number,
): boolean {
  const name = atrule.name.toLowerCase();
  if (name === 'font-face') {
    if (!atrule.block || atrule.prelude) return false;
    return (
      sanitizeBlock(atrule.block, resolve, true, depth + 1) &&
      hasFontSrcUrl(atrule.block)
    );
  }
  if (nestedAtRules.has(name)) {
    if (!isSafePrelude(atrule.prelude)) return false;
    if (!atrule.block) return name === 'layer' && atrule.prelude !== null;
    return sanitizeBlock(atrule.block, resolve, false, depth + 1);
  }
  if (keyframeAtRules.has(name)) {
    if (!atrule.block || !isSafePrelude(atrule.prelude)) return false;
    return sanitizeBlock(atrule.block, resolve, false, depth + 1);
  }
  return false;
}

export function sanitizeInlineStyle(
  input: string,
  resolve?: ResourceResolver,
): string {
  try {
    const ast = parse(input, {
      context: 'declarationList',
      parseCustomProperty: true,
    }) as DeclarationList;
    ast.children.forEach((node, item) => {
      if (
        node.type !== 'Declaration' ||
        !sanitizeDeclaration(node, resolve, false)
      ) {
        ast.children.remove(item);
      }
    });
    return ast.children.isEmpty ? '' : generate(ast);
  } catch {
    return '';
  }
}

export function sanitizeStylesheet(
  input: string,
  resolve?: ResourceResolver,
): string {
  try {
    const ast = parse(input, { parseCustomProperty: true }) as StyleSheet;
    ast.children.forEach((node, item) => {
      const keep =
        node.type === 'Rule'
          ? sanitizeRule(node, resolve, 0)
          : node.type === 'Atrule'
            ? sanitizeAtrule(node, resolve, 0)
            : false;
      if (!keep) ast.children.remove(item);
    });
    return ast.children.isEmpty
      ? ''
      : generate(ast).replace(/<(?=\/style)/gi, '\\3c ');
  } catch {
    return '';
  }
}

export function sanitizeMediaAttribute(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed || controlChars.test(trimmed)) return undefined;
  try {
    const ast = parse(trimmed, { context: 'mediaQueryList' });
    if (!isSafePrelude(ast)) return undefined;
    const generated = generate(ast).trim();
    return generated || undefined;
  } catch {
    return undefined;
  }
}

export function* cssResourceReferences(
  css: string,
  context: 'stylesheet' | 'declarationList' = 'stylesheet',
): Generator<string> {
  const refs: string[] = [];
  try {
    const ast = parse(css, { context, parseCustomProperty: true });
    walk(ast, {
      visit: 'Url',
      enter(node) {
        const href = node.value.trim();
        if (href) refs.push(href);
      },
    });
  } catch {
    return;
  }
  yield* refs;
}
