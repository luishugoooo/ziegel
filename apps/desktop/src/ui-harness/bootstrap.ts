import { installMapleHarness } from './mock-api';

// Attach window.maple and window.__mapleHarness before the real renderer entry
// and its module-level Svelte stores evaluate.
installMapleHarness();

await import('../renderer/src/main');
