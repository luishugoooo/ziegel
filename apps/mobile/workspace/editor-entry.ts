import '@fontsource-variable/inter';
import '@fontsource-variable/source-serif-4';
import '@ziegel/ui/styles/tokens.css';
import '@ziegel/editor/styles/markdown.css';
import 'katex/dist/katex.min.css';
import './style.css';
import { mount } from 'svelte';
import Note from './Note.svelte';

const theme = matchMedia('(prefers-color-scheme: dark)');
const syncTheme = () =>
  document.documentElement.classList.toggle('dark', theme.matches);
syncTheme();
theme.addEventListener('change', syncTheme);

const root = document.getElementById('root');
if (root) {
  root.textContent = '';
  mount(Note, { target: root });
}
