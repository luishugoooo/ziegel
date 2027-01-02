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
  let waiting = $state(false);
  async function submit() {
    if(waiting){
      syncStore.account=await api.completeBrowserSignIn(code);
    }else{
      await api.startBrowserSignIn();
      waiting=true;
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
    <Button type="button" variant="ghost" disabled={busy} onclick={() => void run(async()=>{
      await api.cancelSignIn();
      waiting=false;
      code='';
    })}>Cancel</Button>
  {:else}
    <Button type="submit" variant="default" disabled={busy}>Sign in to Ziegel</Button>
  {/if}
</form>
