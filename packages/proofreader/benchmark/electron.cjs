// Launch with the desktop workspace's Electron binary and an isolated userData path.
const { readFileSync, writeFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { app, BrowserWindow, session } = require('electron');
const [inputFile, outputFile, rendererFile] = process.argv.slice(-3);
const input = JSON.parse(readFileSync(inputFile, 'utf8'));
app.disableHardwareAcceleration();
const deadline = setTimeout(
  () => {
    console.error('Spellcheck benchmark timed out');
    app.exit(1);
  },
  input.rounds === 0 ? 600000 : 120000,
);
app
  .whenReady()
  .then(async () => {
    const ses = session.defaultSession;
    ses.setSpellCheckerEnabled(true);
    ses.setSpellCheckerLanguages([input.language]);
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        spellcheck: true,
        preload: join(__dirname, 'preload.cjs'),
        backgroundThrottling: false,
      },
    });
    await win.loadURL(
      'data:text/html;charset=utf-8,<!DOCTYPE html><body></body>',
    );
    const run = (code) => win.webContents.executeJavaScript(code);
    const known = {
      'en-US': 'library',
      'de-DE': 'Wissenschaft',
      'fr-FR': 'bibliothèque',
    }[input.language];
    const ready = `!window.spellcheck.isWordMisspelled('${known}') && window.spellcheck.isWordMisspelled('zzxqvvxz')`;
    while (!(await run(ready)))
      await new Promise((resolve) => setTimeout(resolve, 100));
    if (ses.getSpellCheckerLanguages().join() !== input.language)
      throw new Error('Incorrect dictionary');
    await run(readFileSync(rendererFile, 'utf8'));
    const report = await run(`window.benchmark(${JSON.stringify(input)})`);
    const dictionaries = readdirSync(
      join(app.getPath('userData'), 'Dictionaries'),
    ).filter((file) => file.endsWith('.bdic'));
    writeFileSync(
      outputFile,
      JSON.stringify({
        ...report,
        engine: 'electron',
        version: process.versions.electron,
        dictionaries,
      }),
    );
    clearTimeout(deadline);
    app.quit();
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
