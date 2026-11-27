/** Manifest V3 WebExtension APIs shared across Chromium and Firefox. */
export interface ExtensionEvent<Listener> {
  addListener(listener: Listener): void;
}

export interface ExtensionTab {
  id?: number;
  url?: string;
  title?: string;
}

export interface ExtensionChangeInfo {
  status?: 'loading' | 'complete';
  url?: string;
}

export interface ExtensionMessageSender {
  id?: string;
  url?: string;
  tab?: ExtensionTab;
  frameId?: number;
}

export type ExtensionMessageListener = (
  message: unknown,
  sender: ExtensionMessageSender,
  sendResponse: (response: unknown) => void,
) => boolean | undefined;

export interface ExtensionApi {
  runtime: {
    readonly id: string;
    getURL(path: string): string;
    sendMessage<Response>(message: unknown): Promise<Response>;
    readonly onMessage: ExtensionEvent<ExtensionMessageListener>;
    readonly onInstalled: ExtensionEvent<() => void>;
    readonly onStartup: ExtensionEvent<() => void>;
  };
  tabs: {
    query(queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
    }): Promise<ExtensionTab[]>;
    sendMessage<Response>(
      tabId: number,
      message: unknown,
      options?: { frameId?: number },
    ): Promise<Response>;
    readonly onRemoved: ExtensionEvent<(tabId: number) => void>;
    readonly onUpdated: ExtensionEvent<
      (
        tabId: number,
        changeInfo: ExtensionChangeInfo,
        tab: ExtensionTab,
      ) => void
    >;
  };
  action: {
    setIcon(details: {
      tabId?: number;
      path: string | Record<number, string>;
    }): Promise<void>;
  };
  storage: {
    readonly local: {
      get(keys: string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
  permissions: {
    contains(permissions: { origins: string[] }): Promise<boolean>;
    request(permissions: { origins: string[] }): Promise<boolean>;
  };
}

declare global {
  var browser: ExtensionApi | undefined;
  var chrome: ExtensionApi | undefined;
}

export function extensionApi(): ExtensionApi {
  const api = globalThis.browser ?? globalThis.chrome;
  if (!api) throw new Error('WebExtension API is unavailable.');
  return api;
}

export function isFirefoxExtension(
  api: ExtensionApi = extensionApi(),
): boolean {
  return api.runtime.getURL('').startsWith('moz-extension:');
}
