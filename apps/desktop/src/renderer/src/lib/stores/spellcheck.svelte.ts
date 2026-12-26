import type { ProseMode, WritingContext } from '@ziegel/editor/writing';
import { SvelteMap } from 'svelte/reactivity';
import type { SpellcheckState } from '../../../../shared/ipc';
import {
  type DictionaryScope,
  type DocumentScope,
  documentProofreading,
  type ProofreadingChange,
} from '../../../../shared/proofreading';

const DEFAULT_STATE: SpellcheckState = {
  version: -1,
  enabled: true,
  styleEnabled: false,
  languages: [],
  activeLanguages: [],
  availableLanguages: [],
  english: 'en-US',
  projects: {},
  words: [],
};

class SpellcheckStore {
  state = $state.raw<SpellcheckState>(DEFAULT_STATE);
  readonly detected = new SvelteMap<string, string>();

  get enabled() {
    return this.state.enabled;
  }

  get styleEnabled() {
    return this.state.styleEnabled;
  }

  get languages() {
    return this.state.languages;
  }

  private apply(next: SpellcheckState) {
    if (next.version <= this.state.version) return;
    this.state = next;
    this.detected.clear();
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

  async setStyleEnabled(enabled: boolean) {
    const api = window.ziegel?.spellcheck;
    if (api) this.apply(await api.setStyleEnabled(enabled));
  }

  async setLanguages(languages: string[]) {
    const api = window.ziegel?.spellcheck;
    if (api) this.apply(await api.setLanguages(languages));
  }

  async update(change: ProofreadingChange) {
    this.apply(await window.ziegel.spellcheck.update(change));
  }

  writingContext(
    mode: ProseMode,
    scope: DocumentScope,
    academicWords: ReadonlySet<string>,
    onError?: (message: string) => void,
    declaration?: string | null,
  ): WritingContext {
    const { language, selection, words, ignored } = documentProofreading(
      this.state,
      scope,
      declaration,
    );
    const docId = documentId(scope);
    const revision = this.state.version;
    const addWord = (target: DictionaryScope) => (word: string) => {
      void this.update({ kind: 'words', scope: target, add: [word] }).catch(
        (error: unknown) =>
          onError?.(
            error instanceof Error ? error.message : 'Could not save word.',
          ),
      );
    };
    const api = window.ziegel?.spellcheck;
    let closed = false;
    return {
      mode,
      docId,
      language: language ?? null,
      enabled: this.enabled && selection !== 'off',
      revision,
      // Personal words are supplied by the main process.
      dictionaryWords: new Set(words),
      academicWords,
      ignoredWords: new Set(ignored),
      backend: api
        ? {
            check: async (request) => {
              const result = await api.check(request);
              if (
                !closed &&
                !language &&
                result.language &&
                this.state.version === revision
              ) {
                this.detected.set(docId, result.language);
              }
              return result.diagnostics;
            },
            closeDocument: () => {
              closed = true;
              this.detected.delete(docId);
              void api.closeDocument(docId).catch(() => {});
            },
          }
        : null,
      onAddWord: addWord({}),
      onAddProjectWord: addWord({ projectId: scope.projectId }),
      onIgnoreWord: addWord(scope),
    };
  }
}

export function documentId(scope: DocumentScope) {
  return `${scope.projectId}\0${scope.path}`;
}

export const spellcheck = new SpellcheckStore();
