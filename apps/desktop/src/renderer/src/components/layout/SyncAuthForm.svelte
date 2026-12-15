<script lang="ts">
  import { syncStore } from '../../lib/stores/sync.svelte';
  import Button from '@ziegel/ui/Button.svelte';
  import Input from '@ziegel/ui/Input.svelte';

  let { busy, run }: {
    busy: boolean;
    run: (action: () => Promise<unknown>) => Promise<void>;
  } = $props();

  const api = window.ziegel.sync;
  let email = $state('');
  let code = $state('');
  let method = $state<'email' | 'passkey'>();

  async function submit() {
    if (method) {
      if (!code.trim()) return;
      syncStore.account = method === 'passkey'
        ? await api.completePasskeySignIn(code)
        : await api.verifyOtp(email, code);
      return;
    }
    if (!email.trim()) return;
    await api.requestOtp(email.trim());
    method = 'email';
  }
</script>

<form class="flex flex-wrap items-center gap-2" onsubmit={(event) => {
  event.preventDefault();
  void run(submit);
}}>
  {#if method}
    <Input aria-label={method === 'email' ? 'Email sign-in code' : 'Browser sign-in code'}
      placeholder={method === 'email' ? 'Six-digit email code' : 'Code from browser'}
      inputmode={method === 'email' ? 'numeric' : 'text'} autocomplete="one-time-code"
      class="w-auto flex-1" bind:value={code} disabled={busy} />
    <Button type="submit" size="sm" variant="default" disabled={busy || !code.trim()}>Sign in</Button>
    <Button type="button" size="sm" variant="ghost" disabled={busy} onclick={() => {
      method = undefined;
      code = '';
    }}>Back</Button>
  {:else}
    <Input aria-label="Sync account email" type="email" placeholder="Email address"
      autocomplete="email" class="w-auto flex-1" bind:value={email} disabled={busy} />
    <Button type="submit" size="sm" variant="default" disabled={busy || !email.trim()}>Send code</Button>
    <Button type="button" size="sm" variant="outline" disabled={busy} onclick={() => void run(async () => {
      await api.startPasskeySignIn();
      method = 'passkey';
    })}>Use passkey</Button>
  {/if}
</form>
