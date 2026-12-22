import { preferencesKey, readStorageRecord, savePreferences } from '../storage';

export type ThemeMode = 'light' | 'dark' | 'system';
export type NoteFont = 'serif' | 'sans';

class ThemePreferences {
  mode = $state<ThemeMode>('system');
  dimPagesInDark = $state(true);
  noteFont = $state<NoteFont>('serif');
  dark = $state(false);

  connect() {
    const preferences = readStorageRecord(preferencesKey);
    const mode = preferences.theme;
    this.mode = mode === 'light' || mode === 'dark' ? mode : 'system';
    this.dimPagesInDark = preferences.dimPages !== false;
    this.noteFont = preferences.noteFont === 'sans' ? 'sans' : 'serif';
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const stop = $effect.root(() => {
      $effect(() => {
        this.apply(media.matches);
        savePreferences({
          theme: this.mode,
          dimPages: this.dimPagesInDark,
          noteFont: this.noteFont,
        });
      });
    });
    const update = (event: MediaQueryListEvent) => this.apply(event.matches);
    media.addEventListener('change', update);
    return () => {
      stop();
      media.removeEventListener('change', update);
    };
  }

  private apply(systemDark: boolean) {
    const dark = this.mode === 'system' ? systemDark : this.mode === 'dark';
    const root = document.documentElement;
    root.classList.toggle('dark', dark);
    root.dataset.dimPages = String(this.dimPagesInDark);
    root.dataset.noteFont = this.noteFont;
    this.dark = dark;
    void window.ziegel?.shell.setWindowTheme(dark).catch(console.error);
  }

  toggle() {
    this.mode = this.dark ? 'light' : 'dark';
  }
}

export const theme = new ThemePreferences();
