import { expect, test } from 'bun:test';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import type {
  WorkspaceChangeEvent,
  WorkspaceSnapshot,
} from '../src/shared/ipc';
import { WORKSPACE_UPDATED } from '../src/shared/ipc';
import {
  bindRequests,
  type RequestChannel,
} from '../src/shared/ipc-descriptor';
import { createHarnessMiddleware } from '../src/ui-harness/harness-server.mts';
import {
  decodeMessage,
  encodeMessage,
  HARNESS_HEADER,
  type HarnessPush,
  type ScenarioState,
} from '../src/ui-harness/transport';

test('runs real workspace commands across HTTP and delivers revisioned events over SSE', async () => {
  const harness = createHarnessMiddleware();
  const server = createServer(harness.middleware);
  const abort = new AbortController();
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function send<T>(
    route: string,
    method: 'POST' | 'DELETE',
    body?: unknown,
  ) {
    const response = await fetch(base + route, {
      method,
      signal: AbortSignal.timeout(3000),
      headers: { [HARNESS_HEADER]: '1', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : encodeMessage(body),
    });
    const text = await response.text();
    if (!response.ok)
      throw new Error(decodeMessage<{ error: string }>(text).error);
    return decodeMessage<T>(text);
  }
  try {
    const init = await send<{ id: string; state: ScenarioState }>(
      '/session',
      'POST',
      { scenario: 'welcome' },
    );
    expect(init.state.snapshot).toBeNull();
    const session = (route: string) => `/${route}?id=${init.id}`;
    const stream = await fetch(base + session('events'), {
      signal: abort.signal,
    });
    expect(stream.headers.get('content-type')).toBe('text/event-stream');
    if (!stream.body) throw new Error('Missing event stream.');
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    async function nextFrame() {
      while (!buffer.includes('\n\n')) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Harness stream closed prematurely.');
        buffer += decoder.decode(value, { stream: true });
      }
      const end = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return frame;
    }
    expect(await nextFrame()).toBe('event: ready\ndata: {}');
    async function nextWorkspaceEvent(): Promise<WorkspaceChangeEvent> {
      for (;;) {
        const frame = await nextFrame();
        const { channel, payload } = decodeMessage<HarnessPush>(
          frame.slice('data: '.length),
        );
        if (channel === WORKSPACE_UPDATED)
          return payload as WorkspaceChangeEvent;
      }
    }

    const command = async (channel: RequestChannel, ...args: unknown[]) =>
      (
        await send<{ result: unknown }>(session('command'), 'POST', {
          channel,
          args,
        })
      ).result;
    const api = bindRequests(command);
    const opened = (await api.workspaces.open()) as WorkspaceSnapshot;
    const root = dirname(dirname(opened.path));
    expect((await nextWorkspaceEvent()).kind).toBe('activated');

    const title = 'Harness handler integration';
    const target = await api.sources.add({
      title,
      type: 'article',
      doi: '10.1234/ziegel-harness',
    });
    const duplicate = await api.sources.add({
      title: `${title} copy`,
      type: 'article',
    });
    await api.sources.update(duplicate.id, { title, doi: target.doi });
    expect((await api.sources.findDuplicates()).flat()).toEqual(
      expect.arrayContaining([target.id, duplicate.id]),
    );
    const merged = await api.sources.merge(target.id, duplicate.id);
    expect(merged.id).toBe(target.id);
    expect(
      (await api.workspaces.getActive())?.workspace.sources.some(
        ({ id }) => id === duplicate.id,
      ),
    ).toBe(false);
    const sourcePath = join(
      opened.path,
      '.ziegel/sources',
      `${target.id}.json`,
    );
    expect(JSON.parse(await readFile(sourcePath, 'utf8'))).toMatchObject({
      title,
      id: target.id,
    });

    for (const format of ['bib', 'ris', 'json'] as const) {
      expect(
        await api.sources.exportBibliography(
          opened.workspace.meta.id,
          [target.id],
          format,
        ),
      ).toBe(true);
      const exported = await readFile(
        join(root, 'samples', `bibliography.${format}`),
        'utf8',
      );
      expect(exported).toContain(title);
      if (format === 'json')
        expect(JSON.parse(exported)).toMatchObject([
          { id: target.citekey, title },
        ]);
      if (format === 'ris') expect(exported).toStartWith('TY  - JOUR');
      if (format === 'bib') expect(exported).toStartWith('@article{');
    }

    const note = await api.notes.create(
      'notes/integration.md',
      '# Integration\n',
    );
    const group = await api.noteCollections.create({ name: 'Integration' });
    expect(
      (await api.notes.updateCollections(note.path, [group.id])).collectionIds,
    ).toEqual([group.id]);
    const movedNote = await api.notes.rename(note.path, 'notes/moved.md');
    expect(await api.notes.read(movedNote.path)).toContain('# Integration');
    await expect(access(join(opened.path, note.path))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    const typst = await api.typst.create('typst/integration.typ', '= Start');
    await api.typst.write(typst.path, '= Updated');
    await api.typst.createFolder('typst/integration');
    const movedTypst = await api.typst.move(
      typst.path,
      'typst/integration/main.typ',
    );
    expect(await api.typst.read(movedTypst.path)).toBe('= Updated');
    await api.typst.delete('typst/integration');
    expect(
      (await api.typst.list()).some(({ path }) => path === movedTypst.path),
    ).toBe(false);

    const events: WorkspaceChangeEvent[] = [];
    let sawFolder = false;
    for (let index = 0; index < 24; index++) {
      const event = await nextWorkspaceEvent();
      events.push(event);
      if (!event.typstEntries) continue;
      const folderExists = event.typstEntries.typstFolders.some(
        ({ path }) => path === 'typst/integration',
      );
      if (sawFolder && !folderExists) break;
      sawFolder ||= folderExists;
    }
    expect(sawFolder).toBe(true);
    expect(events.every(({ kind }) => kind === 'delta')).toBe(true);
    expect(events.map(({ revision }) => revision)).toEqual(
      events.map((_event, index) => events[0].revision + index),
    );
    expect(
      events.some(({ deletedSourceIds }) =>
        deletedSourceIds?.includes(duplicate.id),
      ),
    ).toBe(true);
    expect(
      events.flatMap(({ renamedPaths }) => renamedPaths ?? []),
    ).toContainEqual({ kind: 'note', from: note.path, to: movedNote.path });

    const epub = await api.sources.getReaderManifest('src-field-notes');
    expect(epub).toMatchObject({ kind: 'epub', sectionCount: 2 });
    expect(
      (
        await api.sources.searchReaderDocument(
          'src-field-notes',
          'What does the author notice?',
        )
      ).map(({ sectionIndex }) => sectionIndex),
    ).toEqual([0, 1]);
    expect(
      await api.sources.getReaderManifest('src-web-margins'),
    ).toMatchObject({ kind: 'snapshot', sectionCount: 1 });
    expect(await api.sources.readPdf('src-vance-2025')).toBeInstanceOf(
      Uint8Array,
    );
    const vance = opened.workspace.sources.find(
      ({ id }) => id === 'src-vance-2025',
    );
    expect(vance?.attachments[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(vance?.highlights.length).toBeGreaterThan(0);
    const passage = vance?.highlights.find((h) => h.text);
    if (!passage) throw new Error('Missing fixture passage');
    const doc = `# Findings\n\n![[hl:${passage.id}]]\n\n![[hl:missing]]\n`;
    await api.notes.write(movedNote.path, doc);
    expect(
      await api.notes.exportMarkdown(opened.workspace.meta.id, movedNote.path),
    ).toBe(true);
    const exportedNote = await readFile(
      join(root, 'samples', 'moved.md'),
      'utf8',
    );
    expect(exportedNote).toContain(`> ${passage.text.split('\n')[0]}`);
    expect(exportedNote).toContain('Vance');
    expect(exportedNote).toContain('ziegel://source/src-vance-2025?hl=');
    expect(exportedNote).toContain('![[hl:missing]]');
    expect(await api.notes.read(movedNote.path)).toBe(doc);
    for (const highlight of vance?.highlights ?? []) {
      expect(highlight.attachmentSha256).toBe(vance?.attachments[0]?.sha256);
    }
    expect(await api.nosco.getIndex('src-vance-2025')).toMatchObject({
      engine: 'nosco',
    });

    const links = await send<{ links: string[] }>(session('command'), 'POST', {
      channel: 'ziegel:shell:openExternal',
      args: ['https://typst.app/docs/'],
    });
    expect(links.links).toEqual(['https://typst.app/docs/']);
    await expect(
      api.typst.importPaths(['/tmp/unapproved.typ']),
    ).rejects.toThrow('inside the harness workspace');
    const dropped = await send<{ result: unknown }>(
      session('command'),
      'POST',
      {
        channel: 'ziegel:typst:importPaths',
        args: [['drop-key']],
        drops: [
          {
            key: 'drop-key',
            name: 'dropped.typ',
            bytes: new TextEncoder().encode('= Dropped'),
          },
        ],
      },
    );
    expect(dropped.result).toEqual([
      { path: 'typst/dropped.typ', kind: 'typst' },
    ]);
    expect(await api.typst.read('typst/dropped.typ')).toBe('= Dropped');
    const files = await api.import.pickReferenceFiles();
    expect(
      (await api.import.importReferenceFiles({ filePaths: files }))
        .importedSources,
    ).toBe(1);

    const zotero = await api.import.pickZoteroDir();
    if (!zotero) throw new Error('Zotero fixture unavailable.');
    expect(zotero.libraries.map(({ name }) => name)).toContain('Lab Shared');
    const imported = await api.import.runZotero({
      dataDir: zotero.installation.dataDir,
      sessionId: zotero.sessionId,
      mode: 'current-workspace',
      targetWorkspaceId: opened.workspace.meta.id,
      libraryIds: [1],
      allCollections: true,
      includeAttachments: true,
    });
    expect(imported.totals).toMatchObject({
      importedSources: 1,
      attachmentsImported: 1,
    });

    const reset = await send<ScenarioState>(session('scenario'), 'POST', {
      scenario: 'empty',
    });
    await expect(access(root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(reset.snapshot?.workspace.sources).toEqual([]);
    if (!reset.snapshot)
      throw new Error('Empty fixture workspace did not open.');
    const resetRoot = dirname(dirname(reset.snapshot.path));
    await send(session('session'), 'DELETE');
    await expect(access(resetRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    abort.abort();
    await harness.dispose();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
}, 8000);
