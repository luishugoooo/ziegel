import { mount } from 'svelte';
import App from './App.svelte';
import './style.css';

// An opaque WebView origin can expose getRandomValues but omit randomUUID.
if (!crypto.randomUUID)
  Object.defineProperty(crypto, 'randomUUID', {
    value: () => {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 15) | 64;
      bytes[8] = (bytes[8] & 63) | 128;
      return [...bytes]
        .map(
          (n, i) =>
            ([4, 6, 8, 10].includes(i) ? '-' : '') +
            n.toString(16).padStart(2, '0'),
        )
        .join('');
    },
  });
const scheme = matchMedia('(prefers-color-scheme: dark)');
function theme() {
  document.documentElement.classList.toggle('dark', scheme.matches);
}
scheme.addEventListener('change', theme);
theme();
const root = document.getElementById('root');
if (root) {
  root.replaceChildren();
  mount(App, { target: root });
}
