import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectorServer } from '../src/main/connector-server';
import { ProjectManager } from '../src/main/project-manager';
import type { ProjectUpdatedEvent } from '../src/shared/ipc';

let scratch: string;
let root: string;
let manager: ProjectManager;
let connector: ConnectorServer;
let projectEvents: ProjectUpdatedEvent[];

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'maple-connector-test-'));
  root = join(scratch, 'project');
  projectEvents = [];
  manager = new ProjectManager({
    registryDir: join(scratch, 'registry'),
    onProjectUpdated: (event) => projectEvents.push(event),
  });
  connector = new ConnectorServer(manager, { port: 0, version: '0.1.0' });
  expect(await connector.start()).toBe(true);
});

afterEach(async () => {
  await connector.stop();
  await rm(scratch, { recursive: true, force: true });
});

const endpoint = (path: string) => `http://127.0.0.1:${connector.port}${path}`;
const extensionOrigin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';

test('reports the active project and collections and imports a source with its PDF', async () => {
  const project = await manager.createProject(root, 'Research');
  const collection = await manager.addCollection({ name: 'Fieldwork' });
  const response = await fetch(endpoint('/api/status'), {
    headers: { Origin: extensionOrigin },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('access-control-allow-origin')).toBe(
    extensionOrigin,
  );
  const status = await response.json();
  expect(status).toMatchObject({
    ok: true,
    app: 'maple',
    version: '0.1.0',
    activeProjectId: project.project.meta.id,
    projects: [
      {
        id: project.project.meta.id,
        collections: [{ id: collection.id, name: 'Fieldwork' }],
      },
    ],
  });
  expect(await (await fetch(endpoint('/api/projects'))).json()).toEqual(
    status.projects,
  );

  const pdfBytes = '%PDF-1.7\n';
  const pdf = createServer((_request, response) =>
    response
      .writeHead(200, { 'Content-Type': 'application/pdf' })
      .end(pdfBytes),
  );
  await new Promise<void>((done) => pdf.listen(0, '127.0.0.1', done));
  try {
    const address = pdf.address();
    if (!address || typeof address === 'string')
      throw new Error('Test PDF server is unavailable.');
    const imported = await fetch(endpoint('/api/import'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: extensionOrigin },
      body: JSON.stringify({
        collectionId: collection.id,
        source: { title: 'Field Notes', type: 'article' },
        pdfUrl: `http://127.0.0.1:${address.port}/paper.pdf`,
      }),
    });
    expect(imported.status).toBe(201);
    const body = await imported.json();
    expect(body).toMatchObject({
      ok: true,
      source: { title: 'Field Notes', collectionIds: [collection.id] },
    });
    expect(await readFile(join(root, body.source.pdfPath), 'utf8')).toBe(
      pdfBytes,
    );
    expect(await readFile(join(root, 'references.bib'), 'utf8')).toContain(
      'Field Notes',
    );
    expect(projectEvents.at(-1)?.snapshot?.project.sources[0].id).toBe(
      body.source.id,
    );
  } finally {
    await new Promise<void>((done) => pdf.close(() => done()));
  }
});

test('imports into a recent project without changing the active project', async () => {
  const background = await manager.createProject(root, 'Background');
  const current = await manager.createProject(
    join(scratch, 'active'),
    'Current',
  );
  const response = await fetch(endpoint('/api/import'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectId: background.project.meta.id,
      source: { title: 'Background import' },
    }),
  });
  expect(response.status).toBe(201);
  await response.json();
  expect(await readFile(join(root, 'references.bib'), 'utf8')).toContain(
    'Background import',
  );
  expect((await manager.getActiveProject())?.project.sources).toEqual([]);
  expect(projectEvents.at(-1)).toMatchObject({
    projectId: background.project.meta.id,
    activeProjectId: current.project.meta.id,
  });
});

test('handles an occupied port and rejects requests from an unsupported origin', async () => {
  const duplicate = new ConnectorServer(manager, {
    port: connector.port,
    version: '0.1.0',
  });
  expect(await duplicate.start()).toBe(false);
  expect((await duplicate.status()).ok).toBe(false);
  await duplicate.stop();

  const response = await fetch(endpoint('/api/status'), {
    headers: { Origin: 'https://outside.example' },
  });
  expect(response.status).toBe(403);
  expect(response.headers.has('access-control-allow-origin')).toBe(false);
  await response.json();
});

test('accepts requests from Firefox extension origins', async () => {
  await manager.createProject(root, 'Firefox Research');
  const firefoxOrigin = 'moz-extension://12345678-1234-4123-8123-123456789abc';
  const statusResponse = await fetch(endpoint('/api/status'), {
    headers: { Origin: firefoxOrigin },
  });
  expect(statusResponse.status).toBe(200);
  expect(statusResponse.headers.get('access-control-allow-origin')).toBe(
    firefoxOrigin,
  );
  await statusResponse.json();

  const importResponse = await fetch(endpoint('/api/import'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: firefoxOrigin },
    body: JSON.stringify({
      source: { title: 'Firefox Import', type: 'article' },
    }),
  });
  expect(importResponse.status).toBe(201);
  expect(importResponse.headers.get('access-control-allow-origin')).toBe(
    firefoxOrigin,
  );
  await importResponse.json();
});
