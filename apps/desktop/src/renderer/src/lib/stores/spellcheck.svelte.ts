import type { SpellcheckState } from '../../../../shared/ipc';
import type { ProseMode } from '../prose';
import type { WritingContext } from '../writing-extension';

const DEFAULT_STATE: SpellcheckState = {
  version: -1,
  enabled: true,
  languages: [],
  activeLanguages: [],
  availableLanguages: [],
  usesSystemLanguages: false,
  words: [],
};

class SpellcheckStore {
  state = $state.raw<SpellcheckState>(DEFAULT_STATE);
  ignoredWords = $state.raw<string[]>([]);
  revision = $state(0);
  private lastDocumentIntent: string | null = null;

  get enabled() {
    return this.state.enabled;
  }

  get languages() {
    return this.state.languages;
  }

  get activeLanguages() {
    return this.state.activeLanguages;
  }

  get availableLanguages() {
    return this.state.availableLanguages;
  }

  get usesSystemLanguages() {
    return this.state.usesSystemLanguages;
  }

  get words() {
    return this.state.words;
  }

  private apply(next: SpellcheckState) {
    if (next.version < this.state.version) return;
    this.state = next;
    this.revision += 1;
  }

  connect() {
    const api = window.ziegel?.spellcheck;
    if (!api) return () => {};
    let active = true;
    void api
      .getState()
      .then((next) => {
        if (active) this.apply(next);
      })
      .catch(console.warn);
    const off = window.ziegel.events.onSpellcheckUpdated?.((next) => {
      if (active) this.apply(next);
    });
    return () => {
      active = false;
      off?.();
    };
  }

  async setEnabled(enabled: boolean) {
    const api = window.ziegel?.spellcheck;
    if (api) this.apply(await api.setEnabled(enabled));
  }

  async setLanguages(languages: string[]) {
    const api = window.ziegel?.spellcheck;
    if (api) this.apply(await api.setLanguages(languages));
  }

  setDocumentLanguage(language: string | null, projectKey?: string | null) {
    const normalized = language?.trim() || null;
    const intent = `${projectKey ?? ''}:${normalized ?? ''}`;
    if (this.state.usesSystemLanguages || intent === this.lastDocumentIntent) {
      return;
    }
    this.lastDocumentIntent = intent;
    void window.ziegel?.spellcheck
      .setDocumentLanguage(normalized)
      .then((next) => this.apply(next))
      .catch(console.warn);
  }

  async addWord(word: string) {
    const api = window.ziegel?.spellcheck;
    if (api) this.apply(await api.addWord(word));
  }

  async removeWord(word: string) {
    const api = window.ziegel?.spellcheck;
    if (api) this.apply(await api.removeWord(word));
  }

  ignoreWord(word: string) {
    const trimmed = word.trim().normalize('NFC');
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (this.ignoredWords.some((entry) => entry.toLowerCase() === key)) return;
    this.ignoredWords = [...this.ignoredWords, trimmed];
    this.revision += 1;
  }

  writingContext(
    mode: ProseMode,
    academicWords: ReadonlySet<string>,
    onError?: (message: string) => void,
  ): WritingContext {
    return {
      mode,
      enabled: this.enabled,
      revision: this.revision,
      dictionaryWords: new Set(
        this.words.map((word) => word.normalize('NFC').toLowerCase()),
      ),
      academicWords,
      ignoredWords: new Set(
        this.ignoredWords.map((word) => word.normalize('NFC').toLowerCase()),
      ),
      backend: window.ziegel?.spellcheck ?? null,
      onAddWord: (word) => {
        void this.addWord(word).catch((error: unknown) => {
          const message =
            error instanceof Error
              ? error.message
              : 'Could not add word to dictionary.';
          onError?.(message);
        });
      },
      onIgnoreWord: (word) => this.ignoreWord(word),
    };
  }
}

export const spellcheck = new SpellcheckStore();
