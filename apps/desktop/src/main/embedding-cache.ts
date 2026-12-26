import { createHash } from 'node:crypto';
import { readdir, readFile, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  collectSourceEmbeddingInputs,
  EMBEDDING_CHUNKER_VERSION,
  EMBEDDING_DIMENSION,
  EMBEDDING_MODEL_ID,
  EMBEDDING_MODEL_SHA256,
  EMBEDDING_RECIPE_VERSION,
  type EmbeddingPassage,
  type SemanticPdfIndex,
  type SourceItem,
} from '@ziegel/shared';
import {
  atomicWrite,
  canonicalJson,
  fileInfo,
  isMissing,
  projectPath,
} from './project-files';
export interface EmbeddingRecipe {
  recipeVersion: number;
  chunkerVersion: number;
  modelId: string;
  modelSha256: string;
  dim: number;
}
export const defaultEmbeddingRecipe: EmbeddingRecipe = {
  recipeVersion: EMBEDDING_RECIPE_VERSION,
  chunkerVersion: EMBEDDING_CHUNKER_VERSION,
  modelId: EMBEDDING_MODEL_ID,
  modelSha256: EMBEDDING_MODEL_SHA256,
  dim: EMBEDDING_DIMENSION,
};
export function computeEmbeddingFingerprint(
  passages: readonly Pick<EmbeddingPassage, 'formattedInput'>[],
  recipe: Partial<EmbeddingRecipe> = {},
) {
  return createHash('sha256')
    .update(
      canonicalJson([
        { ...defaultEmbeddingRecipe, ...recipe },
        passages.map((passage) => passage.formattedInput),
      ]),
    )
    .digest('hex');
}
export function computeSourceEmbeddingInputDigest(
  source: SourceItem,
  index: SemanticPdfIndex | null,
  recipe: Partial<EmbeddingRecipe> = {},
) {
  const inputs = collectSourceEmbeddingInputs(source, index);
  return createHash('sha256')
    .update(
      canonicalJson([
        { ...defaultEmbeddingRecipe, ...recipe },
        inputs.title,
        inputs.items.map((item) => ({
          chunkSuffix: item.chunkSuffix,
          zone: item.zone,
          section: item.section,
          page: item.page,
          text: item.text,
        })),
      ]),
    )
    .digest('hex');
}
export type EmbeddingManifestPassage = Omit<
  EmbeddingPassage,
  'text' | 'formattedInput'
> & { row: number };
export interface EmbeddingManifestEntry {
  fingerprint: string;
  inputDigest?: string;
  pdfSha256?: string;
  updatedAt: string;
  passages: EmbeddingManifestPassage[];
}
export type EmbeddingManifest = Record<string, EmbeddingManifestEntry>;

const transactions = new Map<string, Promise<unknown>>();

export function withProjectEmbeddingCacheLock<T>(
  root: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  const key = resolve(root);
  const task = (transactions.get(key) ?? Promise.resolve()).then(operation);
  const settled = task.then(
    () => undefined,
    () => undefined,
  );
  transactions.set(key, settled);
  return task.finally(() => {
    if (transactions.get(key) === settled) transactions.delete(key);
  });
}
const directory = '.ziegel/cache/embeddings';
const fingerprintPattern = /^[0-9a-f]{64}$/;
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
function shardPath(root: string, fingerprint: string) {
  if (!fingerprintPattern.test(fingerprint)) throw Error('Invalid fingerprint');
  return projectPath(root, `${directory}/${fingerprint}.mvec`);
}
async function ensureIgnore(root: string) {
  const path = await projectPath(root, '.ziegel/cache/.gitignore');
  if (!(await fileInfo(path)) || (await readFile(path, 'utf8')) !== '*\n')
    await atomicWrite(path, '*\n');
}
interface Header {
  version: number;
  fingerprint: string;
  recipe: EmbeddingRecipe;
  dim: number;
  count: number;
  passageKeys: string[];
}
function validate(header: Header, fingerprint: string) {
  if (
    header.version !== 1 ||
    header.fingerprint !== fingerprint ||
    !Number.isSafeInteger(header.dim) ||
    header.dim < 1 ||
    header.recipe.dim !== header.dim ||
    !Number.isInteger(header.recipe.recipeVersion) ||
    !Number.isInteger(header.recipe.chunkerVersion) ||
    typeof header.recipe.modelId !== 'string' ||
    typeof header.recipe.modelSha256 !== 'string' ||
    !Array.isArray(header.passageKeys) ||
    header.count !== header.passageKeys.length ||
    !header.passageKeys.every((key) => typeof key === 'string')
  )
    throw Error('Invalid shard header');
}
async function writeShardFile(
  root: string,
  fingerprint: string,
  recipe: EmbeddingRecipe,
  passageKeys: readonly string[],
  vectors: Float32Array,
) {
  const path = await shardPath(root, fingerprint),
    header = {
      version: 1,
      fingerprint,
      recipe,
      dim: recipe.dim,
      count: passageKeys.length,
      passageKeys: [...passageKeys],
    };
  validate(header, fingerprint);
  if (
    vectors.length !== header.count * header.dim ||
    !vectors.every(Number.isFinite)
  )
    throw Error('Invalid shard matrix');
  const json = Buffer.from(JSON.stringify(header)),
    offset = 12 + Math.ceil(json.length / 4) * 4,
    buffer = Buffer.alloc(offset + vectors.byteLength);
  buffer.write('MVEC');
  buffer.writeUInt32LE(1, 4);
  buffer.writeUInt32LE(json.length, 8);
  json.copy(buffer, 12);
  const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  if (littleEndian) {
    Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength).copy(
      buffer,
      offset,
    );
  } else {
    for (let i = 0; i < vectors.length; i++)
      buffer.writeFloatLE(vectors[i], offset + i * 4);
  }
  await ensureIgnore(root);
  await atomicWrite(path, buffer);
}
export async function readShard(root: string, fingerprint: string) {
  try {
    const buffer = await readFile(await shardPath(root, fingerprint));
    if (
      buffer.toString('latin1', 0, 4) !== 'MVEC' ||
      buffer.readUInt32LE(4) !== 1
    )
      return null;
    const headerLength = buffer.readUInt32LE(8),
      offset = 12 + Math.ceil(headerLength / 4) * 4,
      header: Header = JSON.parse(
        buffer.toString('utf8', 12, 12 + headerLength),
      );
    validate(header, fingerprint);
    const count = header.count * header.dim;
    if (buffer.length !== offset + count * 4) return null;
    let vectors: Float32Array;
    if (IS_LITTLE_ENDIAN) {
      if ((buffer.byteOffset + offset) % 4 === 0) {
        vectors = new Float32Array(
          buffer.buffer,
          buffer.byteOffset + offset,
          count,
        ).slice();
      } else {
        const copy = new Uint8Array(count * 4);
        copy.set(buffer.subarray(offset, offset + count * 4));
        vectors = new Float32Array(copy.buffer);
      }
    } else {
      vectors = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        vectors[i] = buffer.readFloatLE(offset + i * 4);
      }
    }
    for (let i = 0; i < vectors.length; i++) {
      if (!Number.isFinite(vectors[i])) return null;
    }
    return { ...header, vectors };
  } catch {
    return null;
  }
}
export async function readManifest(root: string): Promise<EmbeddingManifest> {
  try {
    const manifest: EmbeddingManifest = JSON.parse(
      await readFile(
        await projectPath(root, `${directory}/manifest.json`),
        'utf8',
      ),
    );
    if (
      !manifest ||
      typeof manifest !== 'object' ||
      Array.isArray(manifest) ||
      !Object.values(manifest).every(
        (entry) =>
          fingerprintPattern.test(entry.fingerprint) &&
          (entry.inputDigest === undefined ||
            fingerprintPattern.test(entry.inputDigest)) &&
          typeof entry.updatedAt === 'string' &&
          Array.isArray(entry.passages) &&
          entry.passages.every(
            (passage) =>
              Number.isInteger(passage.row) &&
              passage.row >= 0 &&
              typeof passage.passageKey === 'string' &&
              Array.isArray(passage.lexicalIds) &&
              passage.lexicalIds.every((id) => typeof id === 'string') &&
              ['body', 'abstract', 'caption'].includes(passage.zone) &&
              typeof passage.title === 'string' &&
              typeof passage.snippet === 'string',
          ),
      )
    )
      return {};
    return manifest;
  } catch {
    return {};
  }
}
async function writeManifestFile(root: string, manifest: EmbeddingManifest) {
  await ensureIgnore(root);
  await atomicWrite(
    await projectPath(root, `${directory}/manifest.json`),
    JSON.stringify(manifest),
  );
}
export function writeShard(...args: Parameters<typeof writeShardFile>) {
  return withProjectEmbeddingCacheLock(args[0], () => writeShardFile(...args));
}

export function writeManifest(root: string, manifest: EmbeddingManifest) {
  return withProjectEmbeddingCacheLock(root, () =>
    writeManifestFile(root, manifest),
  );
}

export function readEmbeddingManifest(
  root: string,
): Promise<EmbeddingManifest> {
  return withProjectEmbeddingCacheLock(root, () => readManifest(root));
}

export function commitSourceEmbedding(
  root: string,
  sourceId: string,
  entry: EmbeddingManifestEntry | null,
  vectors: Float32Array | null,
  isCurrent: () => boolean = () => true,
) {
  return withProjectEmbeddingCacheLock(root, async () => {
    const manifest = await readManifest(root);
    if (!isCurrent()) return;
    if (!entry) {
      if (!Object.hasOwn(manifest, sourceId)) return;
      delete manifest[sourceId];
    } else if (vectors) {
      const keys = entry.passages.map((passage) => passage.passageKey);
      const existing = await readShard(root, entry.fingerprint);
      if (!isCurrent()) return;
      if (!existing || !matchesEmbeddingShard(existing, keys)) {
        await writeShardFile(
          root,
          entry.fingerprint,
          defaultEmbeddingRecipe,
          keys,
          vectors,
        );
      }
      manifest[sourceId] = entry;
    }
    if (isCurrent()) await writeManifestFile(root, manifest);
  });
}

export function matchesEmbeddingShard(
  shard: NonNullable<Awaited<ReturnType<typeof readShard>>>,
  passageKeys: readonly string[],
): boolean {
  return (
    shard.dim === EMBEDDING_DIMENSION &&
    Object.entries(defaultEmbeddingRecipe).every(
      ([key, value]) => shard.recipe[key as keyof EmbeddingRecipe] === value,
    ) &&
    shard.passageKeys.length === passageKeys.length &&
    passageKeys.every((key, index) => key === shard.passageKeys[index])
  );
}

export function pruneUnusedShards(
  root: string,
  referencedFingerprints: Iterable<string> = [],
) {
  return withProjectEmbeddingCacheLock(root, async () => {
    const keep = new Set(referencedFingerprints);
    for (const entry of Object.values(await readManifest(root))) {
      keep.add(entry.fingerprint);
    }
    try {
      for (const name of await readdir(
        dirname(await projectPath(root, `${directory}/manifest.json`)),
      )) {
        const fingerprint = name.slice(0, -5);
        if (
          name.endsWith('.mvec') &&
          fingerprintPattern.test(fingerprint) &&
          !keep.has(fingerprint)
        ) {
          await unlink(await shardPath(root, fingerprint));
        }
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  });
}

function remapLexicalId(
  id: string,
  fromSourceId: string,
  toSourceId: string,
): string {
  const prefix = `${fromSourceId}:`;
  return id.startsWith(prefix)
    ? `${toSourceId}:${id.slice(prefix.length)}`
    : id;
}
export async function copySourceEmbeddingShard(
  from: string,
  to: string,
  sourceId: string,
  pdfSha256?: string,
  destinationSourceId?: string,
) {
  const copied = await withProjectEmbeddingCacheLock(from, async () => {
    const manifest = await readManifest(from);
    const matched = Object.hasOwn(manifest, sourceId)
      ? ([sourceId, manifest[sourceId]] as const)
      : Object.entries(manifest).find(
          ([, entry]) => pdfSha256 && entry.pdfSha256 === pdfSha256,
        );
    if (!matched) return null;
    const [matchedSourceId, entry] = matched;
    const shard = await readShard(from, entry.fingerprint);
    return shard ? { matchedSourceId, entry, shard } : null;
  });
  if (!copied) return false;
  const { matchedSourceId, entry, shard } = copied;
  return withProjectEmbeddingCacheLock(to, async () => {
    await writeShardFile(
      to,
      shard.fingerprint,
      shard.recipe,
      shard.passageKeys,
      shard.vectors,
    );
    if (destinationSourceId) {
      const destManifest = await readManifest(to);
      destManifest[destinationSourceId] = {
        fingerprint: entry.fingerprint,
        ...(entry.inputDigest ? { inputDigest: entry.inputDigest } : {}),
        ...((pdfSha256 ?? entry.pdfSha256)
          ? { pdfSha256: pdfSha256 ?? entry.pdfSha256 }
          : {}),
        updatedAt: new Date().toISOString(),
        passages: entry.passages.map((passage) => ({
          ...passage,
          lexicalIds: passage.lexicalIds.map((id) =>
            remapLexicalId(id, matchedSourceId, destinationSourceId),
          ),
        })),
      };
      await writeManifestFile(to, destManifest);
    }
    return true;
  });
}
