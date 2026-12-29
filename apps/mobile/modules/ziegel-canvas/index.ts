import { requireNativeView, requireOptionalNativeModule } from 'expo';
import type { ComponentType, Ref } from 'react';
import { Platform, type ViewProps } from 'react-native';

export interface ZiegelCanvasLocalOpsEvent {
  docId: string;
  sessionId: string;
  revision: number;
  opId: string;
  opsJson: string;
}

export interface ZiegelCanvasHistoryEvent {
  docId: string;
  sessionId: string;
  canUndo: boolean;
  canRedo: boolean;
}

export interface ZiegelCanvasItemActionEvent {
  docId: string;
  sessionId: string;
  kind: 'jump-highlight';
  highlightId: string;
  itemId?: string;
}

export interface ZiegelCanvasViewport {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  zoom: number;
}

export interface ZiegelCanvasViewHandle {
  setSession(
    docId: string,
    sessionId: string,
    writable: boolean,
    pickerVisible: boolean,
  ): Promise<void>;
  loadSnapshot(json: string, clearUndo: boolean): Promise<void>;
  applyRemoteOps(json: string): Promise<void>;
  setWidth(width: number): Promise<void>;
  setPaper(paper: string): Promise<void>;
  setCards(json: string): Promise<void>;
  getViewport(): Promise<ZiegelCanvasViewport>;
  revealHighlight(highlightId: string): Promise<void>;
  acknowledge(revision: number): Promise<void>;
  undo(): Promise<void>;
  redo(): Promise<void>;
}

export interface ZiegelCanvasViewProps extends ViewProps {
  ref?: Ref<ZiegelCanvasViewHandle>;
  docId?: string;
  onReady?: () => void;
  onLocalOps?: (event: { nativeEvent: ZiegelCanvasLocalOpsEvent }) => void;
  onHistoryChange?: (event: { nativeEvent: ZiegelCanvasHistoryEvent }) => void;
  onItemAction?: (event: { nativeEvent: ZiegelCanvasItemActionEvent }) => void;
  onError?: (event: {
    nativeEvent: { docId: string; sessionId: string; message: string };
  }) => void;
}

interface NativeCanvasModule {
  isSupported(): boolean;
  finishSession(sessionId: string): Promise<ZiegelCanvasLocalOpsEvent[]>;
}

const nativeModule =
  requireOptionalNativeModule<NativeCanvasModule>('ZiegelCanvas');

export async function finishNativeCanvasSession(sessionId: string) {
  if (!nativeModule) throw new Error('Canvas module unavailable.');
  return nativeModule.finishSession(sessionId);
}

export function isNativeCanvasSupported(): boolean {
  try {
    return (
      Platform.OS === 'ios' &&
      Platform.isPad &&
      Boolean(nativeModule?.isSupported())
    );
  } catch {
    return false;
  }
}

let cachedView: ComponentType<ZiegelCanvasViewProps> | null | undefined;

export function getNativeCanvasView(): ComponentType<ZiegelCanvasViewProps> | null {
  if (cachedView !== undefined) return cachedView;
  if (!isNativeCanvasSupported()) {
    cachedView = null;
    return null;
  }
  try {
    cachedView = requireNativeView<ZiegelCanvasViewProps>('ZiegelCanvas');
  } catch {
    cachedView = null;
  }
  return cachedView ?? null;
}
