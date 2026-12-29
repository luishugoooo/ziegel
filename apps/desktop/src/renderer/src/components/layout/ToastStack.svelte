<script lang="ts">
  import { Check, CircleAlert, Info, X } from 'lucide-svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';

  const styles = {
    success: { icon: Check, color: 'text-ziegel-success' },
    error: { icon: CircleAlert, color: 'text-destructive' },
    info: { icon: Info, color: 'text-ziegel-info' },
  };

  function handlePointerLeave(id: number, event: PointerEvent) {
    const el = event.currentTarget as HTMLElement;
    if (!el.contains(document.activeElement)) {
      workbench.workspace.resumeToast(id);
    }
  }

  function handleFocusOut(id: number, event: FocusEvent) {
    const el = event.currentTarget as HTMLElement;
    const next = event.relatedTarget as Node | null;
    if (!el.contains(next) && !el.matches(':hover')) {
      workbench.workspace.resumeToast(id);
    }
  }
</script>

<div class="pointer-events-none fixed right-3 bottom-3 z-[65] grid w-80 max-w-[calc(100%-1.5rem)] gap-1.5">
  {#each workbench.workspace.toasts as toast (toast.id)}
    {const style = $derived(styles[toast.kind])}
    <div
      role={toast.kind === 'error' ? 'alert' : 'status'}
      class="ziegel-pop-in pointer-events-auto flex items-start gap-2 rounded-md border bg-popover p-2 text-popover-foreground shadow-popover"
      onpointerenter={() => workbench.workspace.pauseToast(toast.id)}
      onpointerleave={(event) => handlePointerLeave(toast.id, event)}
      onfocusin={() => workbench.workspace.pauseToast(toast.id)}
      onfocusout={(event) => handleFocusOut(toast.id, event)}
    >
      <style.icon size={14} strokeWidth={1.75} class={`mt-1 shrink-0 ${style.color}`} />
      <p class="min-w-0 flex-1 py-0.5 text-xs wrap-break-word">{toast.message}</p>
      <Button size="compact" aria-label="Dismiss notification" onclick={() => workbench.workspace.dismissToast(toast.id)}><X size={12} strokeWidth={1.75} /></Button>
    </div>
  {/each}
</div>
