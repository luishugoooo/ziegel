<script lang="ts">
  import { syncUrl } from '#lib/links.ts';
</script>

<svelte:head>
  <title>Legal and contact — Ziegel</title>
</svelte:head>

<h1 class="text-2xl font-semibold tracking-tight">Legal and contact</h1>
<p class="mt-5 text-sm leading-relaxed">
  The service documents cover provider information, privacy, Sync terms and withdrawal.
  You can read them and send a declaration without signing in.
</p>
<nav class="mt-6 grid gap-3 text-sm underline underline-offset-4" aria-label="Service documents">
  <a lang="de" href={syncUrl + '/documents#de'}>Impressum, Datenschutz und Vertragsunterlagen</a>
  <a href={syncUrl + '/documents#en'}>Provider, privacy and contract documents</a>
  <a href={syncUrl + '/cancel'}>Cancel your contract · Verträge hier kündigen</a>
  <a href={syncUrl + '/withdraw'}>Withdraw from a contract · Vertrag widerrufen</a>
  <a href={syncUrl + '/report'}>Report unlawful content</a>
  <a href="mailto:support@ziegel.app">Contact support@ziegel.app</a>
</nav>
