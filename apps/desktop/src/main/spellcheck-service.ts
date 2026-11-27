import type { SpellcheckState } from '../shared/ipc';
import type { SettingsStore } from './settings-store';

export interface SpellcheckSession {
  readonly availableSpellCheckerLanguages: string[];
  setSpellCheckerEnabled(enable: boolean): void;
  getSpellCheckerLanguages(): string[];
  setSpellCheckerLanguages(languages: string[]): void;
  listWordsInSpellCheckerDictionary(): Promise<string[]>;
  addWordToSpellCheckerDictionary(word: string): boolean;
  removeWordFromSpellCheckerDictionary(word: string): boolean;
  on(
    event: 'spellcheck-dictionary-initialized',
    listener: (_event: unknown, languageCode: string) => void,
  ): void;
  off?(
    event: 'spellcheck-dictionary-initialized',
    listener: (_event: unknown, languageCode: string) => void,
  ): void;
}

export interface SpellcheckServiceOptions {
  session: SpellcheckSession;
  settings: SettingsStore;
  platform?: NodeJS.Platform;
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
  available: readonly string[],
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

export class SpellcheckService {
  private readonly session: SpellcheckSession;
  private readonly settings: SettingsStore;
  private readonly usesSystemLanguages: boolean;
  private readonly defaultLocale: string;
  private readonly onUpdated?: (state: SpellcheckState) => void;
  private documentLanguage: string | null = null;
  private initialized = false;
  private disposed = false;
  private version = 0;
  private readonly onDictionaryInitialized = () => {
    if (!this.disposed) void this.emitState().catch(console.warn);
  };

  constructor(options: SpellcheckServiceOptions) {
    this.session = options.session;
    this.settings = options.settings;
    this.usesSystemLanguages =
      (options.platform ?? process.platform) === 'darwin';
    this.defaultLocale = options.defaultLocale || 'en-US';
    this.onUpdated = options.onUpdated;
    this.session.on(
      'spellcheck-dictionary-initialized',
      this.onDictionaryInitialized,
    );
  }

  async initialize(): Promise<SpellcheckState> {
    const current = await this.settings.get();
    this.applySessionConfig(
      current.spellcheckEnabled !== false,
      current.spellcheckLanguages ?? [],
    );
    this.initialized = true;
    return this.snapshot(++this.version);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.session.off?.(
      'spellcheck-dictionary-initialized',
      this.onDictionaryInitialized,
    );
  }

  private resolveActiveLanguages(configured: readonly string[]): string[] {
    const available = this.session.availableSpellCheckerLanguages ?? [];
    if (this.usesSystemLanguages || !available.length) return [];

    if (this.documentLanguage) {
      const override = resolveSpellcheckLanguage(
        this.documentLanguage,
        available,
      );
      if (override) return [override];
    }

    const resolved: string[] = [];
    const add = (tag: string) => {
      const match = resolveSpellcheckLanguage(tag, available);
      if (match && !resolved.includes(match)) resolved.push(match);
    };
    for (const lang of configured) add(lang);
    if (!resolved.length) add(this.defaultLocale);
    if (!resolved.length) add('en-US');
    if (!resolved.length && available[0]) resolved.push(available[0]);
    return resolved;
  }

  private applySessionConfig(enabled: boolean, configured: readonly string[]) {
    try {
      this.session.setSpellCheckerEnabled(enabled);
    } catch (error) {
      console.warn('Ziegel spellcheck enable:', error);
    }
    if (!enabled || this.usesSystemLanguages) return;
    const active = this.resolveActiveLanguages(configured);
    if (!active.length) return;
    try {
      const current = this.session.getSpellCheckerLanguages();
      if (
        current.length !== active.length ||
        current.some((code, i) => code !== active[i])
      ) {
        this.session.setSpellCheckerLanguages(active);
      }
    } catch (error) {
      console.warn('Ziegel spellcheck languages:', error);
    }
  }

  private async listDictionaryWords(): Promise<string[]> {
    return this.session
      .listWordsInSpellCheckerDictionary()
      .then((list) =>
        Array.from(new Set(list.map((w) => w.trim()).filter(Boolean))).sort(
          (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }),
        ),
      )
      .catch(() => [] as string[]);
  }

  private async snapshot(version: number): Promise<SpellcheckState> {
    const current = await this.settings.get();
    const enabled = current.spellcheckEnabled !== false;
    const languages = current.spellcheckLanguages ?? [];
    if (!this.initialized) {
      this.applySessionConfig(enabled, languages);
      this.initialized = true;
    }
    const availableLanguages = [
      ...(this.session.availableSpellCheckerLanguages ?? []),
    ].sort((a, b) => a.localeCompare(b));
    const activeLanguages = this.usesSystemLanguages
      ? []
      : this.session.getSpellCheckerLanguages();
    const words = await this.listDictionaryWords();
    return {
      version,
      enabled,
      languages,
      activeLanguages,
      availableLanguages,
      usesSystemLanguages: this.usesSystemLanguages,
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
    const next = await this.settings.update({ spellcheckEnabled: enabled });
    this.applySessionConfig(enabled, next.spellcheckLanguages ?? []);
    return this.emitState();
  }

  async setLanguages(languages: string[]): Promise<SpellcheckState> {
    const available = this.session.availableSpellCheckerLanguages ?? [];
    const cleaned = this.usesSystemLanguages
      ? languages.map((entry) => entry.trim()).filter(Boolean)
      : Array.from(
          new Set(
            languages
              .map((entry) => resolveSpellcheckLanguage(entry, available))
              .filter((entry): entry is string => Boolean(entry)),
          ),
        );
    const next = await this.settings.update({
      spellcheckLanguages: cleaned.length ? cleaned : undefined,
    });
    this.applySessionConfig(
      next.spellcheckEnabled !== false,
      next.spellcheckLanguages ?? [],
    );
    return this.emitState();
  }

  async setDocumentLanguage(language: string | null): Promise<SpellcheckState> {
    if (this.usesSystemLanguages) return this.getState();
    const available = this.session.availableSpellCheckerLanguages ?? [];
    const resolved = language
      ? (resolveSpellcheckLanguage(language, available) ?? null)
      : null;
    if (resolved === this.documentLanguage) return this.getState();
    this.documentLanguage = resolved;
    const current = await this.settings.get();
    this.applySessionConfig(
      current.spellcheckEnabled !== false,
      current.spellcheckLanguages ?? [],
    );
    return this.emitState();
  }

  async addWord(rawWord: string): Promise<SpellcheckState> {
    const word = rawWord.trim().normalize('NFC');
    if (!word || /[\r\n]/.test(word)) {
      throw new Error('Could not add an invalid word to the dictionary.');
    }
    const added = this.session.addWordToSpellCheckerDictionary(word);
    if (!added) {
      const existing = await this.listDictionaryWords();
      if (
        !existing.some((entry) => entry.toLowerCase() === word.toLowerCase())
      ) {
        throw new Error(`Could not add “${word}” to the dictionary.`);
      }
    }
    return this.emitState();
  }

  async removeWord(rawWord: string): Promise<SpellcheckState> {
    const word = rawWord.trim().normalize('NFC');
    if (!word) return this.getState();
    const removed = this.session.removeWordFromSpellCheckerDictionary(word);
    if (!removed) {
      const existing = await this.listDictionaryWords();
      if (
        existing.some((entry) => entry.toLowerCase() === word.toLowerCase())
      ) {
        throw new Error(`Could not remove “${word}” from the dictionary.`);
      }
    }
    return this.emitState();
  }
}
