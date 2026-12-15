<script lang="ts">
  import type { Session } from '../src/api';
  import { device } from './bridge';

  import Dialog from './Dialog.svelte';

  let {
    done,
    close,
  }: {
    done: (session: Session) => void;
    close: () => void;
  } = $props();
  let sent = $state.raw(false);
  let busy = $state.raw(false);
  let error = $state.raw('');
</script>

<Dialog title="Ziegel Sync" {close}>
  <form
    onsubmit={async (e) => {
      e.preventDefault();
      busy = true;
      error = '';
      const data = new FormData(e.currentTarget),
        origin = String(data.get('server')).trim(),
        email = String(data.get('email')).trim();
      try {
        if (sent) done(await device.login(origin, email, String(data.get('code'))));
        else {
          await device.code(origin, email);
          sent = true;
        }
      } catch (e) {
        error = String(e);
      } finally {
        busy = false;
      }
    }}
  >
    <label>
      Sync server
      <input name="server" type="url" required readonly={sent} placeholder="https://…" />
    </label>
    <label>
      Email
      <input name="email" type="email" required readonly={sent} autocomplete="email" />
    </label>
    {#if sent}
      <label>
        Sign-in code
        <input
          name="code"
          required
          inputmode="numeric"
          pattern="[0-9]{6}"
          autocomplete="one-time-code"
        />
      </label>
    {/if}
    {#if error}
      <p class="error">{error}</p>
    {/if}
    <button type="submit" class="primary" disabled={busy}>
      {#if sent}{'Sign in'}
      {:else}{'Send code'}
      {/if}
    </button>
  </form>
</Dialog>
