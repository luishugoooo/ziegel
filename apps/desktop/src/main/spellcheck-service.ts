import type {
  ProofreadDiagnostic,
  ProofreadRequest,
  SpellcheckState,
} from '../shared/ipc';
import type { ProofreaderBundleOptions } from './proofreader-binary';
import {
  ProofreaderClient,
  type ProofreaderRunner,
} from './proofreader-client';
import type { SettingsStore } from './settings-store';

export const PROOFREADER_LANGUAGES = [
  'de-DE',
  'en-GB',
  'en-US',
  'fr-FR',
] as const;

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

  private resolveActiveLanguages(configured: readonly string[]): string[] {
    const available = PROOFREADER_LANGUAGES;
    const resolved: string[] = [];
    const add = (tag: string) => {
      const match = resolveSpellcheckLanguage(tag, available);
      if (match && !resolved.includes(match)) resolved.push(match);
    };
    for (const lang of configured) add(lang);
    if (!resolved.length) add(this.defaultLocale);
    if (!resolved.length) add('en-US');
    return resolved;
  }

  private async snapshot(version: number): Promise<SpellcheckState> {
    const current = await this.settings.get();
    const enabled = current.spellcheckEnabled !== false;
    const styleEnabled = current.spellcheckStyleEnabled === true;
    const availableLanguages = [...PROOFREADER_LANGUAGES];
    const languages = Array.from(
      new Set(
        (current.spellcheckLanguages ?? [])
          .map((entry) => resolveSpellcheckLanguage(entry, availableLanguages))
          .filter((entry): entry is string => Boolean(entry)),
      ),
    );
    const activeLanguages = this.resolveActiveLanguages(languages);
    const words = current.spellcheckWords ?? [];
    return {
      version,
      enabled,
      styleEnabled,
      languages,
      activeLanguages,
      availableLanguages,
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
    });
    return this.emitState();
  }

  async addWord(rawWord: string): Promise<SpellcheckState> {
    const word = rawWord.trim().normalize('NFC');
    if (!word || word.length > MAX_VOCABULARY_WORD_LEN || /[\r\n]/.test(word)) {
      throw new Error('Could not add an invalid word to the dictionary.');
    }
    const current = await this.settings.get();
    const existing = current.spellcheckWords ?? [];
    const key = word.toLowerCase();
    if (!existing.some((entry) => entry.toLowerCase() === key)) {
      await this.settings.update({ spellcheckWords: [...existing, word] });
    }
    return this.emitState();
  }

  async removeWord(rawWord: string): Promise<SpellcheckState> {
    const word = rawWord.trim().normalize('NFC');
    if (!word) return this.getState();
    const current = await this.settings.get();
    const existing = current.spellcheckWords ?? [];
    const key = word.toLowerCase();
    const next = existing.filter((entry) => entry.toLowerCase() !== key);
    if (next.length !== existing.length) {
      await this.settings.update({
        spellcheckWords: next.length ? next : undefined,
      });
    }
    return this.emitState();
  }

  async check(request: ProofreadRequest): Promise<ProofreadDiagnostic[]> {
    if (this.disposed) return [];
    const current = await this.settings.get();
    if (current.spellcheckEnabled === false) return [];

    const text = typeof request.text === 'string' ? request.text : '';
    if (!text || text.length > MAX_CHECK_TEXT_UNITS) return [];
    const spans = sanitizeSpans(request.spans, text.length);
    if (!spans.length) return [];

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
      : this.resolveActiveLanguages(current.spellcheckLanguages ?? []);

    const vocabSet = new Set<string>();
    const addVocab = (entry: unknown) => {
      if (vocabSet.size >= MAX_CHECK_VOCABULARY || typeof entry !== 'string') {
        return;
      }
      const cleaned = entry.trim();
      if (cleaned && cleaned.length <= MAX_VOCABULARY_WORD_LEN) {
        vocabSet.add(cleaned);
      }
    };
    for (const word of current.spellcheckWords ?? []) addVocab(word);
    if (Array.isArray(request.vocabulary)) {
      for (const word of request.vocabulary) addVocab(word);
    }

    return this.runner.check({
      docId,
      text,
      spans,
      cursorUtf16,
      language: explicitLanguage,
      languages,
      style: current.spellcheckStyleEnabled === true,
      vocabulary: Array.from(vocabSet),
    });
  }

  async closeDocument(docId: string): Promise<void> {
    if (this.disposed || typeof docId !== 'string' || !docId.trim()) return;
    await this.runner.closeDocument(docId.trim().slice(0, 512));
  }
}
