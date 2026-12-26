import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SemanticPdfIndex } from '@ziegel/shared';
import { runCli } from '../../../packages/cli/src/index';
import { ConnectorServer } from '../src/main/connector-server';
import { ProjectManager } from '../src/main/project-manager';
import { SettingsStore } from '../src/main/settings-store';
import type { NoteUpdatedEvent, ProjectChangeEvent } from '../src/shared/ipc';

function blankLetterPdf(): Uint8Array {
  const header = Buffer.from('%PDF-1.7\n%âãÏÓ\n', 'latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << >> >>',
  ];
  let body = '';
  const offsets = objects.map((object, index) => {
    const offset = header.length + body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const xref = `xref\n0 4\n0000000000 65535 f \n${offsets.join('')}`;
  const trailer = `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${header.length + body.length}\n%%EOF\n`;
  return Buffer.concat([header, Buffer.from(body + xref + trailer)]);
}

let scratch: string;
let userDataDir: string;
let openProjectDir: string;
let closedProjectDir: string;
let manager: ProjectManager;
let connector: ConnectorServer;
let projectEvents: ProjectChangeEvent[];
let noteEvents: NoteUpdatedEvent[];

async function execCli(
  argv: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(argv, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
    cwd: options.cwd ?? openProjectDir,
    env: options.env ?? {
      ZIEGEL_USER_DATA: userDataDir,
      HOME: scratch,
      XDG_CONFIG_HOME: join(scratch, 'empty-cfg'),
    },
  });
  return { exitCode, stdout, stderr };
}

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ziegel-cli-bridge-test-'));
  userDataDir = join(scratch, 'userData');
  openProjectDir = join(scratch, 'open-project');
  closedProjectDir = join(scratch, 'closed-project');
  await mkdir(userDataDir, { recursive: true });

  const settings = new SettingsStore(userDataDir);
  const authToken = await settings.ensureConnectorToken();

  projectEvents = [];
  noteEvents = [];
  manager = new ProjectManager({
    registryDir: userDataDir,
    onProjectChange: (event) => projectEvents.push(event),
    onNoteUpdated: (event) => noteEvents.push(event),
  });

  // Create a closed project first, then create/activate the open project.
  await manager.createProject(closedProjectDir, 'Closed Project');
  await manager.createProject(openProjectDir, 'Live Desktop Project');

  // Seed two sources (one with a PDF attachment + cached Nosco index)
  const pdfPath = join(scratch, 'seed.pdf');
  const pdfBytes = blankLetterPdf();
  await writeFile(pdfPath, pdfBytes);
  const pdfSha = createHash('sha256').update(pdfBytes).digest('hex');

  await manager.addSource({
    title: 'Qualitative Coding with Local Tools',
    type: 'article',
    authors: [{ kind: 'person', first: 'Elena', last: 'Rossi' }],
    year: '2025',
    abstract: 'Qualitative study showing 3x faster coding turnaround.',
    tags: ['methods'],
    localFilePath: pdfPath,
  });
  await manager.addSource({
    title: 'Quantitative Citation Network Analysis',
    type: 'article',
    authors: [{ kind: 'person', first: 'Kenji', last: 'Sato' }],
    year: '2024',
    abstract: 'Statistical analysis of bibliographic coupling.',
    tags: ['networks'],
  });

  const semanticIndex: SemanticPdfIndex = {
    version: 2,
    sha256: pdfSha,
    extractedAt: '2026-01-10T00:00:00.000Z',
    engine: 'nosco',
    extractionStatus: 'complete',
    physicalPageCount: 1,
    failedPages: [],
    pageLabels: ['1'],
    document: {
      schema_version: 2,
      extraction_status: 'complete',
      physical_page_count: 1,
      sampled_pages: 1,
      failed_pages: [],
      page_labels: ['1'],
      xmp_diagnostics: [],
      header: {
        schema_version: 2,
        title: 'Qualitative Coding with Local Tools',
      },
      body: [
        {
          number: '3',
          title: 'Findings',
          elements: [
            {
              Paragraph: {
                text: 'Local-first annotation achieved 3x faster coding turnaround with zero sync conflicts.',
                bboxes: [{ page: 1, x: 72, y: 300, width: 468, height: 18 }],
              },
            },
          ],
        },
      ],
    },
  };
  await mkdir(join(openProjectDir, '.ziegel', 'cache'), { recursive: true });
  await writeFile(
    join(openProjectDir, '.ziegel', 'cache', `${pdfSha}.json`),
    JSON.stringify(semanticIndex, null, 2),
  );

  connector = new ConnectorServer(manager, {
    port: 0,
    runtimeFilePath: join(userDataDir, 'cli-bridge.json'),
    authToken,
    version: '0.1.0',
  });
  expect(await connector.start()).toBe(true);
});

afterEach(async () => {
  await connector.stop();
  await rm(scratch, { recursive: true, force: true });
});

describe('ConnectorServer CLI bridge integration', () => {
  test('auto-discovers running bridge via userData runtime descriptor and removes it on stop', async () => {
    const runtimeRaw = await readFile(
      join(userDataDir, 'cli-bridge.json'),
      'utf8',
    );
    expect(JSON.parse(runtimeRaw).port).toBe(connector.port);

    const status = await execCli(['status', '--json']);
    expect(status.exitCode).toBe(0);
    const payload = JSON.parse(status.stdout);
    expect(payload.mode).toBe('bridge');
    expect(payload.bridgeUrl).toBe(`http://127.0.0.1:${connector.port}`);
    expect(payload.counts.sources).toBe(2);

    await connector.stop();
    await expect(
      readFile(join(userDataDir, 'cli-bridge.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // After stopping desktop, CLI seamlessly falls back to standalone mode
    const afterStop = await execCli(['status', '--json']);
    expect(afterStop.exitCode).toBe(0);
    expect(JSON.parse(afterStop.stdout).mode).toBe('standalone');
  });

  test('routes highlights, tagging, smart collections, notes, and bib through live ProjectManager', async () => {
    projectEvents.length = 0;
    noteEvents.length = 0;

    // 1. Add highlight via bridge and verify live ProjectManager state + event
    const hlRes = await execCli([
      'highlights',
      'add',
      'rossi2025',
      '--text',
      '3x faster coding turnaround with zero sync conflicts',
      '--color',
      'blue',
      '--comment',
      'Headline result',
      '--json',
    ]);
    expect(hlRes.exitCode).toBe(0);
    const hlPayload = JSON.parse(hlRes.stdout);
    expect(hlPayload.mode).toBe('bridge');
    expect(hlPayload.anchorMethod).toBe('nosco-bbox');
    expect(hlPayload.highlight.color).toBe('slate');
    expect(hlPayload.highlight.section).toBe('Findings');

    const activeAfterHl = await manager.getActiveProject();
    const rossi = activeAfterHl?.project.sources.find(
      (s) => s.id === hlPayload.sourceId,
    );
    expect(rossi?.highlights).toHaveLength(1);
    expect(rossi?.highlights[0].id).toBe(hlPayload.highlight.id);
    expect(
      projectEvents.some((ev) => ev.upsertedSources?.[0]?.id === rossi?.id),
    ).toBe(true);

    // 2. Batch tag qualitative paper + create smart collection via bridge
    const tagRes = await execCli([
      'sources',
      'tag',
      '--query',
      'qualitative',
      '--add',
      'qualitative',
      '--json',
    ]);
    expect(tagRes.exitCode).toBe(0);
    expect(JSON.parse(tagRes.stdout)).toMatchObject({
      mode: 'bridge',
      matched: 1,
      updated: 1,
    });

    const scRes = await execCli([
      'smart-collections',
      'create',
      'Qualitative Papers',
      '--tag',
      'qualitative',
      '--json',
    ]);
    expect(scRes.exitCode).toBe(0);
    expect(JSON.parse(scRes.stdout)).toMatchObject({
      mode: 'bridge',
      matchCount: 1,
    });

    const activeAfterSc = await manager.getActiveProject();
    expect(activeAfterSc?.project.smartCollections).toHaveLength(1);
    expect(activeAfterSc?.project.smartCollections?.[0].name).toBe(
      'Qualitative Papers',
    );

    // 3. Create & append note via bridge and verify live note events
    const noteRes = await execCli([
      'notes',
      'create',
      'notes/synthesis.md',
      '--title',
      'Synthesis',
      '--embed-highlight',
      hlPayload.highlight.id,
      '--json',
    ]);
    expect(noteRes.exitCode).toBe(0);
    const appendRes = await execCli([
      'notes',
      'append',
      'synthesis',
      '--content',
      'Follow-up question for interviews.',
      '--json',
    ]);
    expect(appendRes.exitCode).toBe(0);
    expect(noteEvents.some((ev) => ev.path === 'notes/synthesis.md')).toBe(
      true,
    );
    expect(await manager.readNote('notes/synthesis.md')).toContain(
      'Follow-up question for interviews.',
    );

    // 4. Regenerate bibliography via bridge
    const bibRes = await execCli(['bib', '--write', '--json']);
    expect(bibRes.exitCode).toBe(0);
    expect(JSON.parse(bibRes.stdout).mode).toBe('bridge');
    expect(
      await readFile(join(openProjectDir, 'references.bib'), 'utf8'),
    ).toContain('rossi2025');
  });

  test('enforces conflict safety: blocks --standalone on open project unless --force, allows standalone on unopened project', async () => {
    // Explicit --standalone on currently open project MUST fail without --force
    const blocked = await execCli(['status', '--standalone', '--json']);
    expect(blocked.exitCode).toBe(1);
    expect(JSON.parse(blocked.stderr).code).toBe('OPEN_PROJECT_CONFLICT');

    // With --force it is explicitly permitted
    const forced = await execCli([
      'status',
      '--standalone',
      '--force',
      '--json',
    ]);
    expect(forced.exitCode).toBe(0);
    expect(JSON.parse(forced.stdout)).toMatchObject({
      mode: 'standalone',
      forcedStandalone: true,
    });

    // Different unopened project runs safely in standalone mode even while Desktop is open on openProjectDir
    const other = await execCli(['status', '--json'], {
      cwd: closedProjectDir,
    });
    expect(other.exitCode).toBe(0);
    expect(JSON.parse(other.stdout)).toMatchObject({
      mode: 'standalone',
      project: { name: 'Closed Project' },
    });
  });

  test('rejects unauthorized and mismatched projectId requests on /api/cli/*', async () => {
    const base = `http://127.0.0.1:${connector.port}`;
    const unauth = await fetch(`${base}/api/cli/project`);
    expect(unauth.status).toBe(401);

    const token = (await new SettingsStore(userDataDir).get()).connectorToken;
    const mismatch = await fetch(`${base}/api/cli/collections/create`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ projectId: 'wrong-project-id', name: 'Nope' }),
    });
    expect(mismatch.status).toBe(409);

    // Browser origins must be rejected on /api/cli/* even with a valid token.
    const browserGet = await fetch(`${base}/api/cli/project`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Origin: 'http://localhost:3000',
      },
    });
    expect(browserGet.status).toBe(403);
    expect(browserGet.headers.get('access-control-allow-origin')).toBeNull();

    const browserPreflight = await fetch(`${base}/api/cli/project`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:3000',
      },
    });
    expect(browserPreflight.status).toBe(403);
    expect(
      browserPreflight.headers.get('access-control-allow-origin'),
    ).toBeNull();
  });
});
