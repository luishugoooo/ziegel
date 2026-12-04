import { installZiegelHarness } from './mock-api';

// Attach window.ziegel and window.__ziegelHarness before the real renderer entry
// and its module-level Svelte stores evaluate.
await installZiegelHarness();

await import('../renderer/src/main');
