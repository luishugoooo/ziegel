export const ZIEGEL_PREVIEW_SOURCE = 'ziegel-typst-preview' as const;

export interface PreviewThemeTokens {
  dark: boolean;
  dimPagesInDark: boolean;
  canvas: string;
  paper: string;
  shadowPaper: string;
  pageFilter: string;
  scrollbar: string;
  pdfSelection: string;
  primary: string;
}

/** Messages sent from TypstPreview.svelte -> injected iframe bridge. */
export type HostToPreviewMessage =
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'theme';
      tokens: PreviewThemeTokens;
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'zoom';
      mode: 'width' | 'percent';
      value?: number;
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'scroll-sync';
      enabled: boolean;
    };

/** Messages sent from injected iframe bridge -> TypstPreview.svelte. */
export type PreviewToHostMessage =
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'ready';
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'state';
      pageNumber: number;
      totalPages: number;
      zoomPercent: number;
      zoomMode: 'width' | 'percent';
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'open-external';
      url: string;
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'shortcut';
      key: string;
      code?: string;
      ctrlKey?: boolean;
      metaKey?: boolean;
      shiftKey: boolean;
      altKey: boolean;
      repeat?: boolean;
    }
  | {
      source: typeof ZIEGEL_PREVIEW_SOURCE;
      type: 'render-status';
      ready: boolean;
    };
