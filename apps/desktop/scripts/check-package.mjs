// Run with Electron's Node runtime so imports and worker reads go through ASAR.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { minimalTwoPagePdf } from '../test/fixtures/two-page-pdf.mjs';

assert(process.argv[2], 'Pass the path to the packaged resources/app.asar');
const archive = resolve(process.argv[2]);
const main = join(archive, 'out/main/index.js');
assert(existsSync(main), `Missing ${main}`);
const requireFromApp = createRequire(main);

function resolvePackaged(id) {
  const file = requireFromApp.resolve(id);
  assert(file.startsWith(archive + sep), `${id} resolved outside app.asar`);
  return file;
}

const { LoroDoc } = requireFromApp(resolvePackaged('loro-crdt'));
const doc = new LoroDoc();
doc.getText('note').insert(0, 'test');
assert.equal(doc.getText('note').toString(), 'test');

const pdfModule = resolvePackaged('pdfjs-dist/legacy/build/pdf.mjs');
const { getDocument } = await import(pathToFileURL(pdfModule).href);
// PDF.js can read page boxes even when its native canvas failed to load.
assert.equal(typeof globalThis.DOMMatrix, 'function', 'Missing PDF.js canvas');
const task = getDocument({ data: new Uint8Array(minimalTwoPagePdf) });
try {
  const pdf = await task.promise;
  assert.deepEqual((await pdf.getPage(2)).view, [0, 0, 600, 800]);
} finally {
  await task.destroy();
}

for (const path of ['loro-crdt/browser', 'pdfjs-dist/build', 'lucide-svelte']) {
  assert(!existsSync(join(archive, 'node_modules', path)), `Redundant ${path}`);
}
