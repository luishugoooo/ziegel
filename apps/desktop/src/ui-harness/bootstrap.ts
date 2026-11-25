import { installZiegelHarness } from './mock-api';

// Attach window.ziegel and window.__ziegelHarness before the real renderer entry
// and its module-level Svelte stores evaluate.
installZiegelHarness();

await import('../renderer/src/main');
