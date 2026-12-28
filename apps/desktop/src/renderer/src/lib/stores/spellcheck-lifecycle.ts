import type { ProofreaderBackend } from '@ziegel/editor/writing';
import type { ProofreadRequest, ProofreadResult } from '../../../../shared/ipc';

export interface SpellcheckApi {
  check(request: ProofreadRequest): Promise<ProofreadResult>;
  closeDocument(docId: string): Promise<void>;
}

export interface CreateDocumentBackendOptions {
  docId: string;
  language?: string;
  revision: number;
  api: SpellcheckApi;
  getVersion: () => number;
  onDetected: (docId: string, language: string) => void;
  onAllClosed: (docId: string) => void;
}

/**
 * Reference-counted per-pane lifecycle pool for proofreader document backends.
 *
 * Each mounted editor pane gets its own isolated handle so closing one split
 * pane never flips another pane's closed flag, never wipes detected language
 * for surviving panes, and only closes the backend document session when the
 * last pane holding that `docId` closes.
 */
export class SpellcheckDocumentPool {
  private readonly activeCounts = new Map<string, number>();

  activeCount(docId: string): number {
    return this.activeCounts.get(docId) ?? 0;
  }

  createBackend(options: CreateDocumentBackendOptions): ProofreaderBackend {
    const {
      docId,
      language,
      revision,
      api,
      getVersion,
      onDetected,
      onAllClosed,
    } = options;
    let state: 'idle' | 'open' | 'closed' = 'idle';

    return {
      openDocument: () => {
        if (state !== 'idle') return;
        state = 'open';
        this.activeCounts.set(docId, (this.activeCounts.get(docId) ?? 0) + 1);
      },
      check: async (request) => {
        const result = await api.check(request);
        if (result.cancelled) {
          return { diagnostics: [], cancelled: true };
        }
        if (
          state !== 'closed' &&
          !language &&
          result.language &&
          getVersion() === revision
        ) {
          onDetected(docId, result.language);
        }
        return { diagnostics: result.diagnostics };
      },
      closeDocument: () => {
        if (state === 'closed') return;
        const wasOpen = state === 'open';
        state = 'closed';
        if (wasOpen) {
          const remaining = (this.activeCounts.get(docId) ?? 1) - 1;
          if (remaining > 0) {
            this.activeCounts.set(docId, remaining);
            return;
          }
          this.activeCounts.delete(docId);
        } else if ((this.activeCounts.get(docId) ?? 0) > 0) {
          return;
        }
        onAllClosed(docId);
        void api.closeDocument(docId).catch(() => {});
      },
    };
  }
}
