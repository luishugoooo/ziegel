<script lang="ts">
  import { Check, CircleAlert, Info, X } from 'lucide-svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '@ziegel/ui/Button.svelte';

  const styles = {
    success: { icon: Check, color: 'text-ziegel-success' },
    error: { icon: CircleAlert, color: 'text-destructive' },
    info: { icon: Info, color: 'text-ziegel-info' },
  };
</script>

<div class="pointer-events-none fixed right-3 bottom-3 z-[65] grid w-80 max-w-[calc(100%-1.5rem)] gap-1.5">
  {#each workbench.project.toasts as toast (toast.id)}
    {const style = $derived(styles[toast.kind])}
    <div class="ziegel-pop-in pointer-events-auto flex items-start gap-2 rounded-md border bg-popover p-2 text-popover-foreground shadow-popover">
      <style.icon size={14} strokeWidth={1.75} class={`mt-1 shrink-0 ${style.color}`} />
      <p role={toast.kind === 'error' ? 'alert' : 'status'} class="min-w-0 flex-1 py-0.5 text-xs wrap-break-word">{toast.message}</p>
      <Button size="compact" aria-label="Dismiss notification" onclick={() => workbench.project.dismissToast(toast.id)}><X size={12} strokeWidth={1.75} /></Button>
    </div>
  {/each}
</div>
