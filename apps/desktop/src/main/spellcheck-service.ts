import type {
  AppSettings,
  ProofreadDiagnostic,
  ProofreadRequest,
  ProofreadResult,
  SpellcheckState,
} from '../shared/ipc';
import {
  type English,
  isLanguage,
  PROOFREADER_LANGUAGES,
  type ProofreadingChange,
} from '../shared/proofreading';
import type { ProofreaderBundleOptions } from './proofreader-binary';
import {
  ProofreaderClient,
  type ProofreaderRunner,
} from './proofreader-client';
import type { SettingsStore } from './settings-store';
import type { WorkspaceMutationEvent } from './workspace-events';

export { PROOFREADER_LANGUAGES };

const MAX_CHECK_TEXT_UNITS = 2_000_000;
const MAX_CHECK_SPANS = 50_000;
const MAX_CHECK_VOCABULARY = 20_000;
const MAX_VOCABULARY_WORD_LEN = 256;

export interface SpellcheckServiceOptions {
  settings: SettingsStore;
  runner?: ProofreaderRunner;
  bundle?: ProofreaderBundleOptions;
  defaultLocale?: string;
  onUpdated?: (state: SpellcheckState) => void;
}

const PREFERRED_REGIONS: Record<string, string[]> = {
  en: ['en-US', 'en-GB'],
  de: ['de-DE', 'de-AT', 'de-CH'],
  fr: ['fr-FR', 'fr-CA'],
  es: ['es-ES', 'es-MX', 'es-419'],
  pt: ['pt-PT', 'pt-BR'],
  nl: ['nl-NL'],
  it: ['it-IT'],
  sv: ['sv-SE'],
  nb: ['nb-NO'],
  da: ['da-DK'],
  pl: ['pl-PL'],
  cs: ['cs-CZ'],
  ru: ['ru-RU'],
  tr: ['tr-TR'],
  el: ['el-GR'],
};

export function resolveSpellcheckLanguage(
  requested: string,
  available: readonly string[] = PROOFREADER_LANGUAGES,
): string | undefined {
  const cleaned = requested.trim().replace(/_/g, '-');
  if (!cleaned || !available.length) return undefined;
  const lower = cleaned.toLowerCase();
  const exact = available.find((code) => code.toLowerCase() === lower);
  if (exact) return exact;

  const [base] = lower.split('-');
  if (!base) return undefined;
  for (const candidate of PREFERRED_REGIONS[base] ?? []) {
    const match = available.find(
      (code) => code.toLowerCase() === candidate.toLowerCase(),
    );
    if (match) return match;
  }
  return available.find(
    (code) =>
      code.toLowerCase() === base || code.toLowerCase().startsWith(`${base}-`),
  );
}

function sanitizeSpans(
  spans: unknown,
  docLength: number,
): Array<[number, number]> {
  if (!Array.isArray(spans)) return [];
  const result: Array<[number, number]> = [];
  let prevEnd = 0;
  for (const entry of spans) {
    if (result.length >= MAX_CHECK_SPANS) break;
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const start = entry[0];
    const end = entry[1];
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < prevEnd ||
      end < start ||
      end > docLength
    ) {
      continue;
    }
    if (end > start) {
      result.push([start, end]);
    }
    prevEnd = end;
  }
  return result;
}

function editWords(
  existing: string[] = [],
  change: Extract<ProofreadingChange, { kind: 'words' }>,
) {
  const { add = [], remove = [] } = change;
  if (
    !Array.isArray(add) ||
    !Array.isArray(remove) ||
    [...add, ...remove].some(
      (word) =>
        typeof word !== 'string' ||
        !word.trim() ||
        word.length > MAX_VOCABULARY_WORD_LEN ||
        /[\r\n]/.test(word),
    )
  ) {
    throw new Error(
      'Invalid word. Enter one word per line, up to 256 characters.',
    );
  }
  const removed = new Set(
    remove.map((word) => word.normalize('NFC').trim().toLowerCase()),
  );
  const words = [
    ...existing.filter((word) => !removed.has(word.toLowerCase())),
    ...add,
  ];
  if (
    new Set(words.map((word) => word.trim().normalize('NFC').toLowerCase()))
      .size > MAX_CHECK_VOCABULARY
  ) {
    throw new Error('A dictionary can contain up to 20,000 words.');
  }
  return words;
}

export class SpellcheckService {
  private readonly settings: SettingsStore;
  private readonly runner: ProofreaderRunner;
  private readonly defaultLocale: string;
  private readonly onUpdated?: (state: SpellcheckState) => void;
  private disposed = false;
  private version = 0;

  constructor(options: SpellcheckServiceOptions) {
    this.settings = options.settings;
    this.runner = options.runner ?? new ProofreaderClient(options.bundle);
    this.defaultLocale = options.defaultLocale || 'en-US';
    this.onUpdated = options.onUpdated;
  }

  async initialize(): Promise<SpellcheckState> {
    return this.snapshot(++this.version);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.runner.dispose();
  }

  private preferences(current: AppSettings) {
    const languages = [
      ...new Set(
        (current.spellcheckLanguages ?? [])
          .map((tag) => resolveSpellcheckLanguage(tag))
          .filter((tag): tag is string => !!tag),
      ),
    ];
    const locale = resolveSpellcheckLanguage(this.defaultLocale);
    const preferred = languages.find((tag) => tag.startsWith('en-')) ?? locale;
    const english: English =
      current.spellcheckEnglish ?? (preferred === 'en-GB' ? 'en-GB' : 'en-US');
    // Keep an existing shortlist. Automatic uses the system language for short or ambiguous prose.
    const primary = locale && !locale.startsWith('en-') ? locale : english;
    const activeLanguages = languages.length
      ? languages
      : [...new Set([primary, english, 'de-DE', 'fr-FR'])];
    return { languages, english, activeLanguages };
  }

  private async snapshot(version: number): Promise<SpellcheckState> {
    const current = await this.settings.get();
    const enabled = current.spellcheckEnabled !== false;
    const styleEnabled = current.spellcheckStyleEnabled === true;
    const availableLanguages = [...PROOFREADER_LANGUAGES];
    const { languages, activeLanguages, english } = this.preferences(current);
    const words = current.spellcheckWords ?? [];
    return {
      version,
      enabled,
      styleEnabled,
      languages,
      activeLanguages,
      availableLanguages,
      english,
      workspaces: current.spellcheckWorkspaces ?? {},
      words,
    };
  }

  async getState(): Promise<SpellcheckState> {
    return this.snapshot(this.version);
  }

  private async emitState(): Promise<SpellcheckState> {
    const version = ++this.version;
    const state = await this.snapshot(version);
    if (!this.disposed && version === this.version) {
      this.onUpdated?.(state);
    }
    return state;
  }

  async setEnabled(enabled: boolean): Promise<SpellcheckState> {
    await this.settings.update({ spellcheckEnabled: enabled });
    if (!enabled && this.runner instanceof ProofreaderClient) {
      this.runner.stopProcess();
    }
    return this.emitState();
  }

  async setStyleEnabled(enabled: boolean): Promise<SpellcheckState> {
    await this.settings.update({ spellcheckStyleEnabled: enabled });
    return this.emitState();
  }

  async setLanguages(languages: string[]): Promise<SpellcheckState> {
    const cleaned = Array.from(
      new Set(
        languages
          .map((entry) =>
            resolveSpellcheckLanguage(entry, PROOFREADER_LANGUAGES),
          )
          .filter((entry): entry is string => Boolean(entry)),
      ),
    );
    await this.settings.update({
      spellcheckLanguages: cleaned.length ? cleaned : undefined,
      ...(cleaned[0] === 'en-GB' || cleaned[0] === 'en-US'
        ? { spellcheckEnglish: cleaned[0] }
        : {}),
    });
    return this.emitState();
  }

  async update(change: ProofreadingChange): Promise<SpellcheckState> {
    await this.settings.update((current) => {
      if (change.kind === 'english') {
        const english = change.value;
        if (english !== 'en-GB' && english !== 'en-US')
          throw new Error('Invalid English preference.');
        return {
          spellcheckEnglish: english,
          spellcheckLanguages: current.spellcheckLanguages?.map((tag) =>
            tag.startsWith('en-') ? english : tag,
          ),
        };
      }
      const { workspaceId, path } =
        change.kind === 'words' ? change.scope : change.document;
      if (
        change.kind === 'words' &&
        workspaceId === undefined &&
        path === undefined
      ) {
        return { spellcheckWords: editWords(current.spellcheckWords, change) };
      }
      if (!workspaceId || typeof workspaceId !== 'string')
        throw new Error('Missing workspace.');
      const workspaces = current.spellcheckWorkspaces ?? {};
      const workspace = Object.hasOwn(workspaces, workspaceId)
        ? workspaces[workspaceId]
        : {};
      if (change.kind === 'words' && path === undefined) {
        workspace.words = editWords(workspace.words, change);
      } else {
        if (!path || typeof path !== 'string' || !/^(notes|typst)\//.test(path))
          throw new Error('Missing document.');
        workspace.documents ??= {};
        workspace.documents[path] ??= {};
        const doc = workspace.documents[path];
        if (change.kind === 'language') {
          if (
            change.value !== 'auto' &&
            change.value !== 'off' &&
            !isLanguage(change.value)
          )
            throw new Error('Invalid language.');
          doc.language = change.value === 'auto' ? undefined : change.value;
        } else {
          doc.ignored = editWords(doc.ignored, change);
        }
      }
      return {
        spellcheckWorkspaces: { ...workspaces, [workspaceId]: workspace },
      };
    });
    return this.emitState();
  }

  async onWorkspaceMutation(event: WorkspaceMutationEvent) {
    if (
      event.type !== 'note:moved' &&
      event.type !== 'note:deleted' &&
      event.type !== 'typst:entryMoved' &&
      event.type !== 'typst:entryDeleted'
    )
      return;
    let changed = false;
    await this.settings.update((current) => {
      const documents =
        current.spellcheckWorkspaces?.[event.workspaceId]?.documents;
      if (!documents) return;
      for (const [path, doc] of Object.entries(documents)) {
        if (path !== event.path && !path.startsWith(`${event.path}/`)) continue;
        delete documents[path];
        if ('newPath' in event)
          documents[event.newPath + path.slice(event.path.length)] = doc;
        changed = true;
      }
      return changed
        ? { spellcheckWorkspaces: current.spellcheckWorkspaces }
        : undefined;
    });
    if (changed) await this.emitState();
  }

  async onWorkspaceDeleted(workspaceId: string) {
    if (!workspaceId) return;
    let changed = false;
    await this.settings.update((current) => {
      const workspaces = current.spellcheckWorkspaces;
      if (!workspaces || !Object.hasOwn(workspaces, workspaceId)) return;
      const next = { ...workspaces };
      delete next[workspaceId];
      changed = true;
      return { spellcheckWorkspaces: next };
    });
    if (changed) await this.emitState();
  }

  async check(request: ProofreadRequest): Promise<ProofreadDiagnostic[]> {
    return (await this.checkWithLanguage(request)).diagnostics;
  }

  async checkWithLanguage(request: ProofreadRequest): Promise<ProofreadResult> {
    if (this.disposed) return { diagnostics: [] };
    const current = await this.settings.get();
    if (current.spellcheckEnabled === false) return { diagnostics: [] };

    const text = typeof request.text === 'string' ? request.text : '';
    if (!text || text.length > MAX_CHECK_TEXT_UNITS) return { diagnostics: [] };
    const spans = sanitizeSpans(request.spans, text.length);
    if (!spans.length) return { diagnostics: [] };

    const docId =
      typeof request.docId === 'string'
        ? request.docId.trim().slice(0, 512)
        : '';
    const cursorUtf16 =
      typeof request.cursorUtf16 === 'number' &&
      Number.isInteger(request.cursorUtf16) &&
      request.cursorUtf16 >= 0 &&
      request.cursorUtf16 <= text.length
        ? request.cursorUtf16
        : null;

    const explicitLanguage =
      typeof request.language === 'string' && request.language.trim()
        ? (resolveSpellcheckLanguage(request.language, PROOFREADER_LANGUAGES) ??
          null)
        : null;
    const languages = explicitLanguage
      ? [explicitLanguage]
      : this.preferences(current).activeLanguages;

    const collectBucket = (entries: unknown): string[] => {
      if (!Array.isArray(entries)) return [];
      const bucket = new Set<string>();
      for (const entry of entries) {
        if (bucket.size >= MAX_CHECK_VOCABULARY) break;
        if (typeof entry !== 'string') continue;
        const cleaned = entry.trim();
        if (cleaned && cleaned.length <= MAX_VOCABULARY_WORD_LEN) {
          bucket.add(cleaned);
        }
      }
      return Array.from(bucket);
    };
    // Keep document/workspace/academic allowlists in their own capped bucket so a
    // large personal dictionary can never crowd them out.
    const documentVocabulary = collectBucket(request.vocabulary);
    const globalVocabulary = collectBucket(current.spellcheckWords);

    return this.runner.check({
      docId,
      text,
      spans,
      cursorUtf16,
      language: explicitLanguage,
      languages,
      style: current.spellcheckStyleEnabled === true,
      vocabulary: documentVocabulary,
      globalVocabulary,
    });
  }

  async closeDocument(docId: string): Promise<void> {
    if (this.disposed || typeof docId !== 'string' || !docId.trim()) return;
    await this.runner.closeDocument(docId.trim().slice(0, 512));
  }
}
