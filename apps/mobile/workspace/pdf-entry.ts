import '@fontsource-variable/inter';
import '@ziegel/ui/styles/tokens.css';
import './style.css';
import { mount } from 'svelte';
import PdfHost from './PdfHost.svelte';

const theme = matchMedia('(prefers-color-scheme: dark)');
const syncTheme = () =>
  document.documentElement.classList.toggle('dark', theme.matches);
syncTheme();
theme.addEventListener('change', syncTheme);

const root = document.getElementById('root');
if (root) {
  root.textContent = '';
  mount(PdfHost, { target: root });
}
