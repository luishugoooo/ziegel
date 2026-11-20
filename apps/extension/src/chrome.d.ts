/** Manifest V3 APIs used by the connector, with Promise-based calls. */
declare namespace chrome {
  interface ExtensionEvent<Listener> {
    addListener(listener: Listener): void;
  }

  namespace runtime {
    interface MessageSender {
      url?: string;
      tab?: tabs.Tab;
      frameId?: number;
    }

    type MessageListener = (
      message: unknown,
      sender: MessageSender,
      sendResponse: (response: unknown) => void,
    ) => boolean | undefined;

    function getURL(path: string): string;
    function sendMessage<Response>(message: unknown): Promise<Response>;
    const onMessage: ExtensionEvent<MessageListener>;
    const onInstalled: ExtensionEvent<() => void>;
    const onStartup: ExtensionEvent<() => void>;
  }

  namespace tabs {
    interface Tab {
      id?: number;
      url?: string;
      title?: string;
    }

    interface ChangeInfo {
      status?: 'loading' | 'complete';
      url?: string;
    }

    function query(queryInfo: {
      active?: boolean;
      currentWindow?: boolean;
    }): Promise<Tab[]>;
    function sendMessage<Response>(
      tabId: number,
      message: unknown,
      options?: { frameId?: number },
    ): Promise<Response>;
    const onUpdated: ExtensionEvent<
      (tabId: number, changeInfo: ChangeInfo, tab: Tab) => void
    >;
  }

  namespace action {
    function setIcon(details: {
      tabId?: number;
      path: string | Record<number, string>;
    }): Promise<void>;
  }

  namespace storage {
    const local: {
      get(keys: string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  }

  namespace permissions {
    function request(permissions: { origins: string[] }): Promise<boolean>;
  }

  namespace scripting {
    function executeScript(details: {
      target: { tabId: number; frameIds?: number[]; allFrames?: boolean };
      files: string[];
    }): Promise<Array<{ frameId: number; documentId?: string }>>;
  }
}
