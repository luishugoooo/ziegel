import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Rectangle } from 'electron';

const defaultWidth = 1360;
const defaultHeight = 860;
const minWindowWidth = 760;
const minWindowHeight = 640;

interface Session {
  workspaceId?: string | null;
  bounds?: Rectangle;
  maximized?: boolean;
}

export class WindowSession {
  private readonly path: string;
  private state: Session = {};

  constructor(userDataDir: string) {
    this.path = join(userDataDir, 'window-session.json');
    try {
      const stored: Session | null = JSON.parse(
        readFileSync(this.path, 'utf8'),
      );
      const bounds = stored?.bounds;
      this.state = {
        workspaceId:
          typeof stored?.workspaceId === 'string' ||
          stored?.workspaceId === null
            ? stored.workspaceId
            : undefined,
        bounds:
          bounds &&
          [bounds.x, bounds.y, bounds.width, bounds.height].every(
            Number.isSafeInteger,
          ) &&
          bounds.width > 0 &&
          bounds.height > 0
            ? bounds
            : undefined,
        maximized: stored?.maximized === true,
      };
    } catch {
      // A missing or unreadable session falls back to the default window.
    }
  }

  get workspaceId() {
    return this.state.workspaceId;
  }

  get maximized() {
    return this.state.maximized;
  }

  get bounds() {
    return this.state.bounds;
  }

  windowOptions(workArea: Rectangle) {
    const saved = this.state.bounds;
    const minWidth = Math.min(minWindowWidth, workArea.width);
    const minHeight = Math.min(minWindowHeight, workArea.height);
    const width = Math.min(
      workArea.width,
      Math.max(minWindowWidth, saved?.width ?? defaultWidth),
    );
    const height = Math.min(
      workArea.height,
      Math.max(minWindowHeight, saved?.height ?? defaultHeight),
    );
    if (!saved) return { width, height, minWidth, minHeight };
    return {
      width,
      height,
      minWidth,
      minHeight,
      x: Math.max(
        workArea.x,
        Math.min(saved.x, workArea.x + workArea.width - width),
      ),
      y: Math.max(
        workArea.y,
        Math.min(saved.y, workArea.y + workArea.height - height),
      ),
    };
  }

  setWorkspace(workspaceId: string | null) {
    if (this.state.workspaceId !== workspaceId) this.save({ workspaceId });
  }

  setWindow(bounds: Rectangle, maximized: boolean) {
    this.save({ bounds, maximized });
  }

  private save(changes: Session) {
    this.state = { ...this.state, ...changes };
    try {
      const tempPath = `${this.path}.tmp`;
      writeFileSync(tempPath, JSON.stringify(this.state), { mode: 0o600 });
      renameSync(tempPath, this.path);
    } catch (error) {
      console.warn('Could not save the window session:', error);
    }
  }
}
