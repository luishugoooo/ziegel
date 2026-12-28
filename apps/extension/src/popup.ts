import type {
  ConnectorImportPayload,
  ConnectorMatchResponse,
  ConnectorStatusResponse,
} from '@ziegel/shared/core';
import { authorSortKey } from '@ziegel/shared/core';
import { buildSourceLink } from '@ziegel/shared/ziegel-links';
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
const pairing = element('pairing');
const pairingForm = element<HTMLFormElement>('pairing-form');
const pairingToken = element<HTMLInputElement>('pairing-token');
const pairingError = element('pairing-error');
const pairSubmit = element<HTMLButtonElement>('pair-submit');
const unavailable = element('unavailable');
const retry = element<HTMLButtonElement>('retry');
const settingsToggle = element<HTMLButtonElement>('settings-toggle');
const settingsForm = element<HTMLFormElement>('settings');
const applySettings = element<HTMLButtonElement>('apply-settings');
const port = element<HTMLInputElement>('port');
const tokenInput = element<HTMLInputElement>('token');
const autoClose = element<HTMLInputElement>('auto-close');
const settingsError = element('settings-error');
const sourceForm = element<HTMLFormElement>('source-form');
const sourceTitle = element('source-title');
const titleInput = element<HTMLInputElement>('title-input');
const editTitle = element<HTMLButtonElement>('edit-title');
const sourceMeta = element('source-meta');
const matchNote = element('match-note');
const workspace = element<HTMLSelectElement>('workspace');
const collection = element<HTMLSelectElement>('collection');
const pdfOption = element('pdf-option');
const attachPdf = element<HTMLInputElement>('attach-pdf');
const snapshotOption = element('snapshot-option');
const attachSnapshot = element<HTMLInputElement>('attach-snapshot');
const snapshotFallback = element<HTMLButtonElement>('snapshot-fallback');
const save = element<HTMLButtonElement>('save');
const saveLabel = element('save-label');
const saveSpinner = element('save-spinner');
const saved = element<HTMLAnchorElement>('saved');
const saveError = element('save-error');

let settings: Settings = { port: DEFAULT_PORT, autoClose: false };
let page: PageDetection | undefined;
let activeTabId: number | undefined;
let status: ConnectorStatusResponse | undefined;
let match: ConnectorMatchResponse | undefined;
let matchRequest = 0;
let matching = false;
let fallbackPayload: ConnectorImportPayload | undefined;
let fallbackBusy = false;
let saveState: 'ready' | 'saving' | 'saved' = 'ready';

const darkMode = matchMedia('(prefers-color-scheme: dark)');
function updateTheme(): void {
  document.documentElement.classList.toggle('dark', darkMode.matches);
}
updateTheme();
darkMode.addEventListener('change', updateTheme);

saved.addEventListener('click', async (event) => {
  if (
    !status?.canOpenSource ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  )
    return;
  event.preventDefault();
  const opened = await sendPopupMessage({
    type: 'ZIEGEL_OPEN_SOURCE',
    url: saved.href,
  }).catch(() => false);
  if (opened) window.close();
  else
    setError(
      saveError,
      'Could not open the source. Check the desktop app and try again.',
    );
});

function setError(node: HTMLElement, message = ''): void {
  node.textContent = message;
  node.hidden = !message;
}

function updateConnection(connected: boolean, checking = false): void {
  const text = checking
    ? 'Checking connection'
    : connected
      ? 'Connected to Ziegel'
      : 'Ziegel is offline';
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
    tokenInput.value = settings.token ?? '';
    autoClose.checked = settings.autoClose;
    setError(settingsError);
    port.focus();
  }
}

settingsToggle.addEventListener('click', () => {
  showSettings(Boolean(settingsForm.hidden));
});

settingsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  setError(settingsError);
  const token = tokenInput.value.trim() || undefined;
  const next: Settings = {
    port: port.valueAsNumber,
    autoClose: autoClose.checked,
    ...(token ? { token } : {}),
  };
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
    await ext.storage.local.set({
      port: next.port,
      autoClose: next.autoClose,
      token: next.token ?? '',
    });
    const connectionChanged =
      next.port !== settings.port || next.token !== settings.token;
    settings = next;
    showSettings(false);
    if (connectionChanged) await refreshStatus();
  } catch {
    setError(settingsError, 'Could not save settings.');
  } finally {
    applySettings.disabled = false;
    settingsToggle.disabled = false;
    if (settingsForm.hidden) settingsToggle.focus();
  }
});

pairingForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const token = pairingToken.value.trim();
  if (!token) return;
  setError(pairingError);
  pairSubmit.disabled = true;
  try {
    await ext.storage.local.set({ token });
    settings = { ...settings, token };
    await refreshStatus();
    if (status && !status.authenticated) {
      setError(pairingError, 'Invalid pairing token. Check Ziegel Settings.');
    }
  } catch {
    setError(pairingError, 'Could not save pairing token.');
  } finally {
    pairSubmit.disabled = false;
  }
});

async function activePage(): Promise<PageDetection | undefined> {
  const [tab] = await ext.tabs.query({ active: true, currentWindow: true });
  activeTabId = tab?.id;
  if (tab?.id === undefined) return;
  try {
    const result = await ext.tabs.sendMessage<PageDetection | null>(
      tab.id,
      { type: 'ZIEGEL_EXTRACT_PAGE' },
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
  const authors = source.authors?.map(authorSortKey).join(', ');
  const details = [authors, source.year, source.venue]
    .filter(Boolean)
    .join(' · ');
  sourceMeta.textContent = (detectedAcademic && details) || hostname;
  sourceMeta.title = sourceMeta.textContent;
  pdfOption.hidden = !pdfUrl;
  snapshotOption.hidden = Boolean(detection.isDirectPdf);
  attachSnapshot.checked = !pdfUrl;
  updateSaveState();
}

function updateCollections(preferred = ''): void {
  const collections =
    status?.workspaces.find(({ id }) => id === workspace.value)?.collections ??
    [];
  collection.replaceChildren(
    new Option('None', ''),
    ...collections.map(({ id, name }) => new Option(name, id)),
  );
  if (collections.some(({ id }) => id === preferred))
    collection.value = preferred;
  updateSaveState();
}

workspace.addEventListener('change', () => {
  setError(saveError);
  updateCollections();
  void refreshMatch();
});

attachPdf.addEventListener('change', updateSaveState);
attachSnapshot.addEventListener('change', updateSaveState);
titleInput.addEventListener('change', () => void refreshMatch());

collection.addEventListener('change', () => {
  updateSaveState();
});

async function refreshMatch(allowWorkspaceSwitch = false): Promise<void> {
  const requestId = ++matchRequest;
  match = undefined;
  if (!page || !status || !workspace.value) {
    matching = false;
    updateSaveState();
    return;
  }
  matching = true;
  updateSaveState();
  const response = await sendPopupMessage({
    type: 'ZIEGEL_MATCH_SOURCE',
    payload: {
      workspaceId: allowWorkspaceSwitch ? undefined : workspace.value,
      source: {
        ...page.source,
        title: titleInput.value.trim() || page.source.title,
      },
      pageUrl: page.pageUrl,
    },
  }).catch(() => undefined);
  if (requestId !== matchRequest) return;
  matching = false;
  match = response?.ok ? response : undefined;
  if (
    allowWorkspaceSwitch &&
    match?.pendingJob &&
    match.pendingJob.workspaceId !== workspace.value &&
    status.workspaces.some((p) => p.id === match?.pendingJob?.workspaceId)
  ) {
    workspace.value = match.pendingJob.workspaceId;
    updateCollections();
  }
  updateSaveState();
}

function showWorkspaces(): void {
  const previousWorkspace = workspace.value;
  const previousCollection = collection.value;
  const workspaces = status?.workspaces ?? [];
  workspace.replaceChildren(
    ...(workspaces.length
      ? workspaces.map(({ id, name }) => new Option(name, id))
      : [new Option('No workspaces', '')]),
  );
  const selected = [previousWorkspace, status?.activeWorkspaceId].find((id) =>
    workspaces.some((entry) => entry.id === id),
  );
  if (selected) workspace.value = selected;
  updateCollections(
    workspace.value === previousWorkspace ? previousCollection : '',
  );
  if (!workspaces.length)
    setError(saveError, 'Create a workspace in Ziegel to save sources.');
}

async function refreshStatus(): Promise<void> {
  loading.hidden = false;
  offline.hidden = true;
  pairing.hidden = true;
  unavailable.hidden = true;
  sourceForm.hidden = true;
  settingsToggle.disabled = true;
  setError(saveError);
  setError(pairingError);
  updateConnection(false, true);
  const response = await sendPopupMessage({ type: 'ZIEGEL_GET_STATUS' }).catch(
    () => undefined,
  );
  status = response && 'ok' in response ? response : undefined;
  const needsPairing = Boolean(status && !status.authenticated);
  updateConnection(Boolean(status) && !needsPairing);
  loading.hidden = true;
  settingsToggle.disabled = false;
  offline.hidden = Boolean(status);
  if (!status) return;
  if (needsPairing) {
    pairing.hidden = false;
    pairingToken.value = settings.token ?? '';
    pairingToken.focus();
    return;
  }
  unavailable.hidden = Boolean(page);
  if (!page) return;
  showWorkspaces();
  sourceForm.hidden = false;
  await refreshMatch(workspace.value === status.activeWorkspaceId);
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

editTitle.addEventListener('click', () =>
  setTitleEditing(Boolean(titleInput.hidden)),
);

function updateSaveState(): void {
  const busy = saveState === 'saving';
  const locked = saveState !== 'ready';
  const existingWithAttachment = match?.status === 'exists_with_attachment';
  const existingWithoutAttachment =
    match?.status === 'exists_without_attachment' || Boolean(match?.pendingJob);
  const addingNewCollection =
    existingWithAttachment &&
    Boolean(collection.value) &&
    !match?.source?.collectionIds.includes(collection.value);

  if (match?.pendingJob) {
    matchNote.textContent = `Waiting for PDF · “${match.pendingJob.title}”`;
    matchNote.hidden = false;
  } else if (existingWithoutAttachment && match?.source) {
    matchNote.textContent = `In workspace (no attachment) · ${match.source.title}`;
    matchNote.hidden = false;
  } else if (existingWithAttachment) {
    matchNote.textContent = 'Already in workspace';
    matchNote.hidden = false;
  } else {
    matchNote.textContent = '';
    matchNote.hidden = true;
  }

  workspace.disabled = locked || !workspace.value;
  collection.disabled =
    locked || !workspace.value || collection.options.length < 2;
  editTitle.disabled = locked;
  titleInput.disabled = locked || Boolean(titleInput.hidden);
  const files = match?.source?.attachments ?? [];
  const hasPdfFile = files.some((file) => file.kind === 'pdf');
  const hasSnapshotFile = files.some((file) => file.kind === 'snapshot');
  attachPdf.disabled = locked || hasPdfFile;
  attachSnapshot.disabled =
    locked || hasSnapshotFile || Boolean(match?.pendingJob);
  const hasPdf = !hasPdfFile && !pdfOption.hidden && attachPdf.checked;
  const hasSnapshot =
    !hasSnapshotFile && !snapshotOption.hidden && attachSnapshot.checked;
  settingsToggle.disabled = busy || fallbackBusy;
  snapshotFallback.hidden = !fallbackPayload;
  snapshotFallback.disabled = fallbackBusy;
  snapshotFallback.setAttribute('aria-busy', String(fallbackBusy));
  snapshotFallback.textContent = fallbackBusy
    ? 'Saving snapshot…'
    : 'Save webpage snapshot instead';
  save.disabled =
    locked ||
    matching ||
    !workspace.value ||
    (existingWithAttachment && !addingNewCollection && !hasPdf && !hasSnapshot);
  save.setAttribute('aria-busy', String(busy));
  save.hidden = saveState === 'saved';
  saved.hidden = saveState !== 'saved';
  saveSpinner.hidden = !busy;
  saveLabel.textContent = busy
    ? existingWithoutAttachment
      ? 'Attaching…'
      : 'Saving…'
    : existingWithAttachment && !hasPdf && !hasSnapshot
      ? addingNewCollection
        ? 'Add to collection'
        : 'Already in workspace'
      : existingWithoutAttachment || existingWithAttachment
        ? hasPdf && hasSnapshot
          ? 'Attach both'
          : hasPdf
            ? 'Attach PDF'
            : hasSnapshot
              ? 'Attach snapshot'
              : 'Update source'
        : page?.detectedAcademic
          ? 'Save to Ziegel'
          : 'Save webpage';
}

sourceForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!page || save.disabled || saveState !== 'ready' || !workspace.value)
    return;
  const title = titleInput.value.trim();
  if (!title) {
    setError(saveError, 'Enter a title for this source.');
    titleInput.focus();
    return;
  }
  setError(saveError);
  const wantsPdf =
    !attachPdf.disabled && !pdfOption.hidden && attachPdf.checked;
  const wantsSnapshot =
    !attachSnapshot.disabled &&
    !snapshotOption.hidden &&
    attachSnapshot.checked;
  const targetSourceId = match?.source?.id;
  const pendingJobId = match?.pendingJob?.jobId;
  const payload: ConnectorImportPayload = {
    workspaceId: workspace.value,
    collectionId: collection.value || undefined,
    ...(targetSourceId ? { targetSourceId } : {}),
    ...(pendingJobId ? { pendingJobId } : {}),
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
    type: 'ZIEGEL_IMPORT_SOURCE',
    payload,
    tabId: activeTabId,
    captureSnapshot: wantsSnapshot && !wantsPdf,
  }).catch(() => undefined);
  if (result?.ok) {
    saveState = 'saved';
    saved.href = buildSourceLink(result.source.id, {
      workspaceId: result.workspaceId,
    });
    const pdfUnavailable = wantsPdf && result.attachedKind !== 'pdf';
    const snapshot =
      wantsSnapshot && wantsPdf
        ? await sendPopupMessage({
            type: 'ZIEGEL_IMPORT_SOURCE',
            payload: {
              ...payload,
              targetSourceId: result.source.id,
              workspaceId: result.workspaceId,
              pendingJobId: undefined,
              pdfUrl: undefined,
              pdfFallbackUrls: undefined,
              isDirectPdf: false,
            },
            tabId: activeTabId,
            captureSnapshot: true,
          }).catch(() => undefined)
        : result;
    const snapshotUnavailable =
      wantsSnapshot && (!snapshot?.ok || snapshot.attachedKind !== 'snapshot');
    if (
      (snapshotUnavailable || (pdfUnavailable && !wantsSnapshot)) &&
      !page.isDirectPdf
    ) {
      fallbackPayload = {
        ...payload,
        targetSourceId: result.source.id,
        pendingJobId: undefined,
        pdfUrl: undefined,
        pdfFallbackUrls: undefined,
        isDirectPdf: false,
      };
    }
    const label = saved.querySelector('span');
    if (label) {
      if (snapshotUnavailable)
        label.textContent = 'Saved · Snapshot unavailable';
      else if (wantsSnapshot && wantsPdf)
        label.textContent = pdfUnavailable
          ? 'Snapshot saved · PDF unavailable'
          : 'PDF and snapshot saved · Open in Ziegel';
      else if (pdfUnavailable) label.textContent = 'Saved · PDF unavailable';
      else if (result.status === 'duplicate')
        label.textContent = 'Already in workspace · Open in Ziegel';
      else if (wantsSnapshot)
        label.textContent = 'Snapshot saved · Open in Ziegel';
      else if (result.status === 'upgraded' && wantsPdf)
        label.textContent = 'PDF attached · Open in Ziegel';
      else label.textContent = 'Saved · Open in Ziegel';
    }
    saved.title = snapshotUnavailable
      ? ((snapshot?.ok ? snapshot.attachmentError : snapshot?.error) ??
        'Could not save snapshot.')
      : pdfUnavailable
        ? (result.attachmentError ?? '')
        : '';
    setTitleEditing(false);
    if (settings.autoClose && !fallbackPayload)
      window.setTimeout(() => window.close(), 2500);
  } else {
    saveState = 'ready';
    setError(saveError, result?.error ?? 'Could not reach Ziegel. Try again.');
  }
  updateSaveState();
  if (saveState === 'saved') saved.focus();
});

snapshotFallback.addEventListener('click', async () => {
  if (!fallbackPayload || fallbackBusy) return;
  fallbackBusy = true;
  setError(saveError);
  updateSaveState();
  const result = await sendPopupMessage({
    type: 'ZIEGEL_IMPORT_SOURCE',
    payload: fallbackPayload,
    tabId: activeTabId,
    captureSnapshot: true,
  }).catch(() => undefined);
  fallbackBusy = false;
  if (result?.ok && result.attachedKind) {
    fallbackPayload = undefined;
    saved.href = buildSourceLink(result.source.id, {
      workspaceId: result.workspaceId,
    });
    const label = saved.querySelector('span');
    if (label)
      label.textContent =
        result.attachedKind === 'snapshot'
          ? 'Snapshot saved · Open in Ziegel'
          : 'Already attached · Open in Ziegel';
    saved.title = '';
    if (settings.autoClose) window.setTimeout(() => window.close(), 2500);
  } else {
    setError(
      saveError,
      (result?.ok ? result.attachmentError : result?.error) ??
        'Could not save the webpage snapshot. Try again.',
    );
  }
  updateSaveState();
  if (fallbackPayload) snapshotFallback.focus();
  else saved.focus();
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
