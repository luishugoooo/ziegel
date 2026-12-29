<script lang="ts">
  import { untrack } from 'svelte';
  import { toCslItem } from '@ziegel/shared';
  import CitationWorker from '../../lib/csl/worker?worker';
  import type { BibliographyFormat } from '../../../../shared/ipc';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import { workspaceViewKey, readViewState, saveViewState } from '../../lib/view-state';
  import Dialog from '../ui/Dialog.svelte';
  import Select from '../ui/Select.svelte';
  import Button from '../ui/Button.svelte';
  import Checkbox from '../ui/Checkbox.svelte';
  let { request }: { request: { selection: string[]; filtered?: string[] } } = $props();
  const workspaceId = untrack(() => workbench.workspace.snapshot?.workspace.meta.id ?? '');
  const key = workspaceViewKey(workspaceId, 'bibliography');
  const saved = readViewState(key);
  const styleOptions = [
    { value: 'apa', label: 'APA 7' },
    { value: 'mla', label: 'MLA 9' },
    { value: 'chicago', label: 'Chicago 18 (author-date)' },
    { value: 'ieee', label: 'IEEE' },
  ];
  const formats = [
    { value: 'bib', label: 'BibTeX' },
    { value: 'ris', label: 'RIS' },
    { value: 'json', label: 'CSL-JSON' },
  ];
  let style = $state(styleOptions.find((o) => o.value === saved.style)?.value ?? 'apa');
  let plain = $state(saved.plain === true);
  let format = $state(formats.find((o) => o.value === saved.format)?.value ?? 'bib');
  let hasDistinctFiltered = $derived(
    Boolean(request.filtered && request.filtered.length !== workbench.workspace.sources.length),
  );
  let scope = $state(
    untrack(() =>
      request.selection.length
        ? 'selection'
        : request.filtered && request.filtered.length !== workbench.workspace.sources.length
          ? 'filtered'
          : 'all',
    ),
  );
  let scopes = $derived([
    ...(request.selection.length
      ? [{ value: 'selection', label: 'Selection (' + request.selection.length + ')' }]
      : []),
    ...(hasDistinctFiltered && request.filtered
      ? [{ value: 'filtered', label: 'Filtered results (' + request.filtered.length + ')' }]
      : []),
    { value: 'all', label: 'Entire library (' + workbench.workspace.sources.length + ')' },
  ]);
  let effectiveScope = $derived(scopes.some((s) => s.value === scope) ? scope : 'all');
  let ids = $derived(
    effectiveScope === 'all'
      ? workbench.workspace.sources.map((s) => s.id)
      : effectiveScope === 'selection'
        ? request.selection
        : (request.filtered ?? []),
  );
  let busy = $state(false);
  function close() {
    if (workbench.sources.bibliography === request) workbench.sources.bibliography = undefined;
  }
  async function submit(kind: 'citation' | 'bibliography' | 'file') {
    busy = true;
    saveViewState(key, { style, format, plain });
    await workbench.workspace.run(async () => {
      if (kind === 'file') {
        if (!(await window.ziegel.sources.exportBibliography(workspaceId, ids, format as BibliographyFormat)))
          return;
      } else {
        const items = ids.map((id) => {
          const source = workbench.workspace.sourcesById.get(id);
          if (!source) throw new Error('A selected source no longer exists.');
          return toCslItem(source);
        });
        const worker = new CitationWorker();
        try {
          const output = await new Promise<{ text: string; html: string }>((resolve, reject) => {
            worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data));
            worker.onerror = () => reject(new Error('Could not load the offline citation processor.'));
            worker.postMessage({ items, style, kind });
          });
          if (workbench.sources.bibliography !== request) return;
          if (plain) await navigator.clipboard.writeText(output.text);
          else
            await navigator.clipboard.write([
              new ClipboardItem({
                'text/plain': new Blob([output.text], { type: 'text/plain' }),
                'text/html': new Blob([output.html], { type: 'text/html' }),
              }),
            ]);
        } finally {
          worker.terminate();
        }
      }
      close();
      workbench.workspace.notify(
        kind === 'file'
          ? 'Bibliography exported'
          : kind === 'citation'
            ? 'Citation copied'
            : 'Bibliography copied',
        'success',
      );
    });
    busy = false;
  }
</script>

<Dialog
  title="Cite or export"
  bind:open={
    () => true,
    (value) => {
      if (!value) close();
    }
  }
  {busy}
>
  <div class="grid gap-1">
    <span class="text-xs text-muted-foreground">Sources</span>
    <Select
      label="Sources"
      options={scopes}
      bind:value={() => effectiveScope, (v) => { scope = v; }}
      disabled={busy}
    />
  </div>
  <div class="grid gap-2 border-t pt-4">
    <div class="grid gap-1">
      <span class="text-xs text-muted-foreground">Citation style</span>
      <Select label="Citation style" options={styleOptions} bind:value={style} disabled={busy} />
    </div>
    <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
      <Checkbox label="Plain text only" bind:checked={plain} disabled={busy} class="text-xs" />
      <div class="flex items-center gap-2">
        <Button variant="outline" disabled={!ids.length || busy} onclick={() => submit('citation')}>
          Copy citation
        </Button>
        <Button variant="default" disabled={!ids.length || busy} onclick={() => submit('bibliography')}>
          Copy bibliography
        </Button>
      </div>
    </div>
  </div>
  <div class="grid gap-1 border-t pt-4">
    <span class="text-xs text-muted-foreground">Export</span>
    <div class="flex items-center justify-between gap-2">
      <Select label="Export format" options={formats} bind:value={format} disabled={busy} class="w-40" />
      <Button variant="outline" disabled={!ids.length || busy} onclick={() => submit('file')}>
        Export file…
      </Button>
    </div>
  </div>
</Dialog>
