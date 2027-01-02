<script lang="ts">
  import { syncStore } from '../../lib/stores/sync.svelte';
  import Button from '../ui/Button.svelte';
  import Input from '../ui/Input.svelte';

  let { busy, run }: {
    busy: boolean;
    run: (action: () => Promise<unknown>) => Promise<void>;
  } = $props();

  const api = window.ziegel.sync;
  let code = $state('');
  const waiting = $derived(
    syncStore.pendingSignInExpiresAt !== null &&
      syncStore.pendingSignInExpiresAt > Date.now(),
  );
  async function submit() {
    if (waiting) {
      syncStore.account = await api.completeBrowserSignIn(code);
      syncStore.pendingSignInExpiresAt = null;
      code = '';
    } else {
      const { expiresAt } = await api.startBrowserSignIn();
      const parsed = Date.parse(expiresAt);
      syncStore.pendingSignInExpiresAt = Number.isFinite(parsed)
        ? parsed
        : Date.now() + 600_000;
    }
  }
</script>

<form class="flex flex-wrap items-center gap-2" onsubmit={(event) => {
  event.preventDefault();
  void run(submit);
}}>
  {#if waiting}
    <Input aria-label="Browser sign-in code" placeholder="Paste code from browser"
      autocomplete="off" class="min-w-44 w-auto flex-1" bind:value={code} disabled={busy} />
    <Button type="submit" variant="default" disabled={busy || !code.trim()}>Continue</Button>
    <Button type="button" variant="ghost" disabled={busy} onclick={() => void run(async () => {
      await api.cancelSignIn();
      syncStore.pendingSignInExpiresAt = null;
      code = '';
    })}>Cancel</Button>
  {:else}
    <Button type="submit" variant="default" disabled={busy}>Sign in to Ziegel</Button>
  {/if}
</form>
