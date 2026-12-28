import type { ProseMode, WritingContext } from '@ziegel/editor/writing';
import { SvelteMap } from 'svelte/reactivity';
import type { SpellcheckState } from '../../../../shared/ipc';
import {
  type DictionaryScope,
  type DocumentScope,
  documentProofreading,
  type ProofreadingChange,
} from '../../../../shared/proofreading';
import { SpellcheckDocumentPool } from './spellcheck-lifecycle';

const DEFAULT_STATE: SpellcheckState = {
  version: -1,
  enabled: true,
  styleEnabled: false,
  languages: [],
  activeLanguages: [],
  availableLanguages: [],
  english: 'en-US',
  workspaces: {},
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

  private readonly pool = new SpellcheckDocumentPool();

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
    const { language, disabled, words, ignored } = documentProofreading(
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
    const backend: WritingContext['backend'] = api
      ? this.pool.createBackend({
          docId,
          language,
          revision,
          api,
          getVersion: () => this.state.version,
          onDetected: (id, detectedLanguage) => {
            this.detected.set(id, detectedLanguage);
          },
          onAllClosed: (id) => {
            this.detected.delete(id);
          },
        })
      : null;
    return {
      mode,
      docId,
      language: language ?? null,
      enabled: this.enabled && !disabled,
      revision,
      // Personal words are supplied by the main process.
      dictionaryWords: new Set(words),
      academicWords,
      ignoredWords: new Set(ignored),
      backend,
      onAddWord: addWord({}),
      onAddWorkspaceWord: addWord({ workspaceId: scope.workspaceId }),
      onIgnoreWord: addWord(scope),
    };
  }
}

export function documentId(scope: DocumentScope) {
  return `${scope.workspaceId}\0${scope.path}`;
}

export const spellcheck = new SpellcheckStore();
