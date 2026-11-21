import type {
  ConnectorImportPayload,
  ConnectorStatusResponse,
} from '@maple/shared';
import { extensionApi, isFirefoxExtension } from './browser';
import { pageFromUrl } from './extractor-fallback';
import { type PageDetection, sendPopupMessage } from './messages';
import {
  connectorPermissionOrigin,
  DEFAULT_PORT,
  isConnectorPort,
  readSettings,
  type Settings,
} from './settings';

const ext = extensionApi();

function element<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing popup element: ${id}`);
  return node as T;
}

const main = element<HTMLElement>('main');
const connection = element('connection');
const loading = element('loading');
const offline = element('offline');
const unavailable = element('unavailable');
const retry = element<HTMLButtonElement>('retry');
const settingsToggle = element<HTMLButtonElement>('settings-toggle');
const settingsForm = element<HTMLFormElement>('settings');
const applySettings = element<HTMLButtonElement>('apply-settings');
const port = element<HTMLInputElement>('port');
const autoClose = element<HTMLInputElement>('auto-close');
const settingsError = element('settings-error');
const sourceForm = element<HTMLFormElement>('source-form');
const sourceTitle = element('source-title');
const titleInput = element<HTMLInputElement>('title-input');
const editTitle = element<HTMLButtonElement>('edit-title');
const sourceMeta = element('source-meta');
const project = element<HTMLSelectElement>('project');
const collection = element<HTMLSelectElement>('collection');
const pdfOption = element('pdf-option');
const attachPdf = element<HTMLInputElement>('attach-pdf');
const save = element<HTMLButtonElement>('save');
const saveLabel = element('save-label');
const saveSpinner = element('save-spinner');
const saved = element('saved');
const saveError = element('save-error');

let settings: Settings = { port: DEFAULT_PORT, autoClose: false };
let page: PageDetection | undefined;
let activeTabId: number | undefined;
let status: ConnectorStatusResponse | undefined;
let saveState: 'ready' | 'saving' | 'saved' = 'ready';

const darkMode = matchMedia('(prefers-color-scheme: dark)');
function updateTheme(): void {
  document.documentElement.classList.toggle('dark', darkMode.matches);
}
updateTheme();
darkMode.addEventListener('change', updateTheme);

function setError(node: HTMLElement, message = ''): void {
  node.textContent = message;
  node.hidden = !message;
}

function updateConnection(connected: boolean, checking = false): void {
  const text = checking
    ? 'Checking connection'
    : connected
      ? 'Connected to Maple'
      : 'Maple is offline';
  connection.classList.toggle('connected', connected);
  connection.title = text;
  connection.setAttribute('aria-label', text);
}

function showSettings(visible: boolean): void {
  settingsForm.hidden = !visible;
  main.inert = visible;
  settingsToggle.setAttribute('aria-expanded', String(visible));
  if (visible) {
    port.value = String(settings.port);
    autoClose.checked = settings.autoClose;
    setError(settingsError);
    port.focus();
  }
}

settingsToggle.addEventListener('click', () => {
  showSettings(settingsForm.hidden);
});

settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  setError(settingsError);
  const next = { port: port.valueAsNumber, autoClose: autoClose.checked };
  if (!isConnectorPort(next.port)) {
    setError(settingsError, 'Enter a port from 1 to 65535.');
    return;
  }
  applySettings.disabled = true;
  settingsToggle.disabled = true;
  try {
    const firefox = isFirefoxExtension(ext);
    const origin = connectorPermissionOrigin(next.port, firefox);
    const needsPermission = !(await ext.permissions.contains({
      origins: [origin],
    }));
    if (
      needsPermission &&
      !(await ext.permissions.request({
        origins: [connectorPermissionOrigin(next.port, firefox)],
      }))
    ) {
      setError(settingsError, 'Allow access to the local port to use it.');
      return;
    }
    await ext.storage.local.set({ ...next });
    const portChanged = next.port !== settings.port;
    settings = next;
    showSettings(false);
    if (portChanged) await refreshStatus();
  } catch {
    setError(settingsError, 'Could not save settings.');
  } finally {
    applySettings.disabled = false;
    settingsToggle.disabled = false;
    if (settingsForm.hidden) settingsToggle.focus();
  }
});

async function activePage(): Promise<PageDetection | undefined> {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id;
  if (tab?.id === undefined) return;
  try {
    const result = await ext.tabs.sendMessage<PageDetection | null>(
      tab.id,
      { type: 'MAPLE_EXTRACT_PAGE' },
      { frameId: 0 },
    );
    if (result) return result;
  } catch {
    // Built-in PDF viewers and tabs opened before installation can lack a content script.
  }
  return pageFromUrl(tab.url, tab.title);
}

function showPage(detection: PageDetection): void {
  const { source, detectedAcademic, hostname, pdfUrl } = detection;
  titleInput.value = source.title;
  sourceTitle.textContent = source.title;
  sourceTitle.title = source.title;
  const authors = source.authors
    ?.map((author) => author.literal ?? author.last)
    .join(', ');
  const details = [authors, source.year, source.venue]
    .filter(Boolean)
    .join(' · ');
  sourceMeta.textContent = (detectedAcademic && details) || hostname;
  sourceMeta.title = sourceMeta.textContent;
  pdfOption.hidden = !pdfUrl;
  updateSaveState();
}

function updateCollections(preferred = ''): void {
  const collections =
    status?.projects.find(({ id }) => id === project.value)?.collections ?? [];
  collection.replaceChildren(
    new Option('None', ''),
    ...collections.map(({ id, name }) => new Option(name, id)),
  );
  if (collections.some(({ id }) => id === preferred))
    collection.value = preferred;
  updateSaveState();
}

project.addEventListener('change', () => {
  setError(saveError);
  updateCollections();
});

function showProjects(): void {
  const previousProject = project.value;
  const previousCollection = collection.value;
  const projects = status?.projects ?? [];
  project.replaceChildren(
    ...(projects.length
      ? projects.map(({ id, name }) => new Option(name, id))
      : [new Option('No projects', '')]),
  );
  const selected = [previousProject, status?.activeProjectId].find((id) =>
    projects.some((entry) => entry.id === id),
  );
  if (selected) project.value = selected;
  updateCollections(
    project.value === previousProject ? previousCollection : '',
  );
  if (!projects.length)
    setError(saveError, 'Create a project in Maple to save sources.');
}

async function refreshStatus(): Promise<void> {
  loading.hidden = false;
  offline.hidden = true;
  unavailable.hidden = true;
  sourceForm.hidden = true;
  settingsToggle.disabled = true;
  setError(saveError);
  updateConnection(false, true);
  const response = await sendPopupMessage({ type: 'MAPLE_GET_STATUS' }).catch(
    () => undefined,
  );
  status = response && 'ok' in response ? response : undefined;
  updateConnection(Boolean(status));
  loading.hidden = true;
  settingsToggle.disabled = false;
  offline.hidden = Boolean(status);
  if (!status) return;
  unavailable.hidden = Boolean(page);
  if (!page) return;
  showProjects();
  sourceForm.hidden = false;
}

retry.addEventListener('click', async () => {
  retry.disabled = true;
  try {
    if (isFirefoxExtension(ext)) {
      await ext.permissions
        .request({
          origins: [connectorPermissionOrigin(settings.port, true)],
        })
        .catch(() => false);
    }
    page = await activePage().catch(() => page);
    if (page) showPage(page);
    await refreshStatus();
  } finally {
    retry.disabled = false;
  }
});

function setTitleEditing(editing: boolean): void {
  editTitle.setAttribute('aria-expanded', String(editing));
  editTitle.setAttribute(
    'aria-label',
    editing ? 'Finish editing title' : 'Edit title',
  );
  editTitle.title = editing ? 'Finish editing title' : 'Edit title';
  titleInput.hidden = !editing;
  titleInput.disabled = !editing || saveState !== 'ready';
  sourceTitle.hidden = editing;
  if (editing) {
    titleInput.focus();
    titleInput.select();
  } else {
    sourceTitle.textContent =
      titleInput.value.trim() || page?.source.title || '';
    sourceTitle.title = sourceTitle.textContent;
    titleInput.value = sourceTitle.textContent;
  }
}

editTitle.addEventListener('click', () => setTitleEditing(titleInput.hidden));

function updateSaveState(): void {
  const busy = saveState === 'saving';
  const locked = saveState !== 'ready';
  project.disabled = locked || !project.value;
  collection.disabled =
    locked || !project.value || collection.options.length < 2;
  editTitle.disabled = locked;
  titleInput.disabled = locked || titleInput.hidden;
  attachPdf.disabled = locked;
  settingsToggle.disabled = busy;
  save.disabled = locked || !project.value;
  save.setAttribute('aria-busy', String(busy));
  save.hidden = saveState === 'saved';
  saved.hidden = saveState !== 'saved';
  saveSpinner.hidden = !busy;
  saveLabel.textContent = busy
    ? 'Saving…'
    : page?.detectedAcademic
      ? 'Save to Maple'
      : 'Save webpage';
}

sourceForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!page || saveState !== 'ready' || !project.value) return;
  const title = titleInput.value.trim();
  if (!title) {
    setError(saveError, 'Enter a title for this source.');
    titleInput.focus();
    return;
  }
  setError(saveError);
  const wantsPdf = !pdfOption.hidden && attachPdf.checked;
  const payload: ConnectorImportPayload = {
    projectId: project.value,
    collectionId: collection.value || undefined,
    source: { ...page.source, title },
    pdfUrl: wantsPdf ? page.pdfUrl : undefined,
    pdfFallbackUrls: wantsPdf ? page.pdfFallbackUrls : undefined,
    pageUrl: page.pageUrl,
    isDirectPdf: wantsPdf && page.isDirectPdf,
  };
  saveState = 'saving';
  showSettings(false);
  updateSaveState();
  const result = await sendPopupMessage({
    type: 'MAPLE_IMPORT_SOURCE',
    payload,
    tabId: activeTabId,
  }).catch(() => undefined);
  if (result?.ok) {
    saveState = 'saved';
    const pdfUnavailable = wantsPdf && !result.pdfAttached;
    const label = saved.querySelector('span');
    if (label)
      label.textContent = pdfUnavailable
        ? 'Saved · PDF unavailable'
        : 'Saved · Open in Maple';
    saved.title = pdfUnavailable ? (result.pdfError ?? '') : '';
    setTitleEditing(false);
    if (settings.autoClose) window.setTimeout(() => window.close(), 2500);
  } else {
    saveState = 'ready';
    setError(saveError, result?.error ?? 'Could not reach Maple. Try again.');
  }
  updateSaveState();
  if (saveState === 'saved') saved.focus();
});

document.addEventListener('keydown', (event) => {
  if (
    event.key === 'Enter' &&
    event.target === document.body &&
    !sourceForm.hidden &&
    settingsForm.hidden &&
    !save.disabled
  ) {
    event.preventDefault();
    sourceForm.requestSubmit(save);
  }
});

async function initialize(): Promise<void> {
  [settings, page] = await Promise.all([
    readSettings().catch(() => settings),
    activePage().catch(() => undefined),
  ]);
  if (page) showPage(page);
  await refreshStatus();
}

void initialize();
