const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

function sveltePlugin() {
  const { compile, compileModule } = require('svelte/compiler');
  return {
    name: 'svelte',
    setup(build) {
      build.onLoad({ filter: /\.svelte\.js$/ }, ({ path: filename }) => ({
        contents: compileModule(fs.readFileSync(filename, 'utf8'), {
          filename,
          generate: 'client',
          dev: false,
        }).js.code,
      }));
      build.onLoad({ filter: /\.svelte$/ }, ({ path: filename }) => {
        const result = compile(fs.readFileSync(filename, 'utf8'), {
          filename,
          generate: 'client',
          css: 'injected',
          dev: false,
        });
        return { contents: result.js.code };
      });
    },
  };
}

function assertCleanInputs(label, metafile) {
  const inputs = Object.keys(metafile.inputs);
  if (inputs.some((file) => /editor\/src\/(?:typst|writing)\//.test(file))) {
    throw new Error(`The mobile ${label} bundle must not include Typst.`);
  }
  if (inputs.some((file) => /(?:^|\/)loro-crdt\//.test(file))) {
    throw new Error(
      `The mobile ${label} WebView must not bundle loro-crdt WASM.`,
    );
  }
  const desktopDependency = inputs.find((file) =>
    /(?:^|\/)(?:bits-ui|tailwindcss|@tailwindcss|tailwind-merge|clsx|@floating-ui)\//.test(
      file,
    ),
  );
  if (desktopDependency) {
    throw new Error(
      `Desktop dependency in mobile ${label} bundle: ${desktopDependency}`,
    );
  }
}

async function buildHtml({ label, entryPoint, outFile, csp, define = {} }) {
  const { outputFiles, metafile } = await esbuild.build({
    conditions: ['svelte', 'browser', 'production'],
    plugins: [sveltePlugin()],
    absWorkingDir: __dirname,
    entryPoints: [entryPoint],
    outdir: 'dist',
    write: false,
    metafile: true,
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['safari17', 'chrome120'],
    loader: { '.woff2': 'dataurl', '.woff': 'empty', '.ttf': 'empty' },
    define: {
      'process.env.NODE_ENV': '"production"',
      ...define,
    },
    logOverride: { 'empty-import-meta': 'silent' },
  });
  assertCleanInputs(label, metafile);
  const js = outputFiles.find((f) => f.path.endsWith('.js')).text;
  const css = outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <style>${css}</style></head><body><div id="root"></div><script>${js.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
  fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'dist', outFile), html);
}

// Build only the two slim document-surface WebViews (CodeMirror 6 editor and PDF.js reader).
// The app shell, navigation, Loro CRDT sync engine, and PencilKit canvas all run natively.
async function bundle() {
  const worker = await esbuild.transform(
    fs.readFileSync(
      require.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs'),
      'utf8',
    ),
    {
      format: 'iife',
      minify: true,
      define: { 'import.meta.url': 'self.location.href' },
    },
  );

  await Promise.all([
    buildHtml({
      label: 'editor',
      entryPoint: 'workspace/editor-entry.ts',
      outFile: 'editor.html',
      csp: "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data: blob:; img-src data: blob:; base-uri 'none'; form-action 'none'",
    }),
    buildHtml({
      label: 'pdf',
      entryPoint: 'workspace/pdf-entry.ts',
      outFile: 'pdf.html',
      csp: "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; font-src data: blob:; img-src data: blob:; worker-src blob:; base-uri 'none'; form-action 'none'",
      define: { PDF_WORKER: JSON.stringify(worker.code) },
    }),
  ]);

  const legacy = path.join(__dirname, 'dist/workspace.html');
  if (fs.existsSync(legacy)) fs.unlinkSync(legacy);
}

bundle().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
