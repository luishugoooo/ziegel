<script lang="ts">
  const workflows = [
    'Ziegel',
    'Overleaf Cloud',
    'Zotero + Word',
    'Zotero + Obsidian',
    'Typst in VS Code',
  ];
  const features = [
    ['Reference manager', 'Built-in', 'External', 'Zotero', 'Zotero', 'External'],
    ['PDF annotations', 'Built-in', false, 'Zotero', 'Zotero', 'Extension'],
    ['Linked Markdown notes', true, false, false, true, 'Extension'],
    ['Cite from highlights', true, false, 'Plugin', 'Plugin', 'Manual'],
    ['Citation graph', 'Built-in', false, 'Plugin', 'Plugin', false],
    ['Typesetting', 'Typst', 'LaTeX', 'Word', 'Plugin', 'Typst'],
    ['Instant local preview', true, 'Cloud', true, 'Plugin', 'Extension'],
    ['Offline writing', true, false, 'Desktop', true, true],
    ['Live collaboration', 'Sync', true, 'OneDrive', 'Plugin', 'Live Share'],
    ['Git version control', 'Local files', 'Paid', false, 'Plugin', 'Built-in'],
  ] as const;

  let availableWidth = $state(0);
  let tableWidth = $state(0);
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard users need focus to scroll an overflowing table.) -->
<div
  role="region"
  aria-label="Feature comparison"
  bind:clientWidth={availableWidth}
  tabindex={tableWidth > availableWidth ? 0 : undefined}
  class="mt-4 overflow-x-auto font-sans text-sm leading-snug focus-visible:outline-2 focus-visible:outline-offset-2"
>
  <table
    bind:clientWidth={tableWidth}
    class="w-full min-w-[42rem] table-fixed border-separate border-spacing-0 text-center"
  >
    <thead>
      <tr>
        <th scope="col">Feature</th>
        {#each workflows as workflow}
          <th scope="col">{workflow}</th>
        {/each}
      </tr>
    </thead>
    <tbody>
      {#each features as [feature, ...values]}
        <tr>
          <th scope="row">{feature}</th>
          {#each values as value}
            <td>
              {#if typeof value === 'boolean'}
                <span aria-hidden="true" class={{ 'text-muted-foreground': !value }}>
                  {value ? '✓' : '—'}
                </span>
                <span class="sr-only">{value ? 'Included' : 'No built-in support'}</span>
              {:else}
                {value}
              {/if}
            </td>
          {/each}
        </tr>
      {/each}
    </tbody>
  </table>
</div>

<style>
  th,
  td {
    padding: 0.625rem 0.375rem;
    text-wrap: balance;
  }

  th {
    font-weight: 600;
  }

  tbody th {
    font-weight: 500;
  }

  tr > :first-child {
    position: sticky;
    left: 0;
    width: 23%;
    padding-left: 0;
    background: var(--background);
    text-align: left;
  }

  tr > :nth-child(2) {
    background: color-mix(in oklab, var(--primary) 7%, transparent);
  }

  tbody th,
  td {
    border-top: 1px solid var(--border);
  }
</style>
