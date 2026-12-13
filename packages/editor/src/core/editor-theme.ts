import { EditorView } from '@codemirror/view';

export const editorTheme = EditorView.theme({
  '&.cm-focused': { outline: 'none' },
  '.cm-content': { caretColor: 'var(--primary)' },
  '.cm-panels': {
    background: 'var(--popover)',
    color: 'var(--popover-foreground)',
    borderColor: 'var(--border)',
  },
  '.cm-panel.cm-search': {
    padding: '6px 26px 6px 8px',
    font: '12px/1.4 var(--font-sans, sans-serif)',
  },
  '.cm-panel.cm-search .cm-textfield': { width: '152px', maxWidth: '100%' },
  '.cm-search .cm-textfield, .cm-search .cm-button': {
    height: '24px',
    border: '1px solid var(--border)',
    borderRadius: '4px',
    background: 'var(--background)',
    color: 'var(--foreground)',
    padding: '0 6px',
    font: 'inherit',
  },
  '.cm-search .cm-button:hover, .cm-search button[name=close]:hover': {
    background: 'var(--accent)',
  },
  '.cm-search :is(input, button):focus-visible': {
    outline: '1px solid var(--primary)',
    outlineOffset: '1px',
  },
  '.cm-panel.cm-search label': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    color: 'var(--muted-foreground)',
    whiteSpace: 'nowrap',
    verticalAlign: 'middle',
    fontSize: '12px',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search input[type=checkbox]': {
    appearance: 'auto',
    accentColor: 'var(--primary)',
    margin: '0',
    width: '13px',
    height: '13px',
    cursor: 'pointer',
  },
  '.cm-panel.cm-search button[name=close]': {
    top: '6px',
    right: '4px',
    width: '20px',
    height: '24px',
    borderRadius: '4px',
    color: 'var(--muted-foreground)',
  },
  '.cm-cursor': { borderLeft: '2px solid var(--primary)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection':
    { background: 'var(--ziegel-selection)' },
  '.cm-selectionMatch': {
    background: 'color-mix(in oklab, var(--primary) 12%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in oklab, var(--hl-amber) 42%, transparent)',
    borderRadius: '2px',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in oklab, var(--primary) 30%, transparent)',
    outline: '1px solid color-mix(in oklab, var(--primary) 50%, transparent)',
  },
  '.cm-snippetField': {
    backgroundColor: 'var(--ziegel-selection)',
    borderRadius: '2px',
  },
  '&.cm-focused .cm-matchingBracket': {
    background: 'var(--accent)',
    borderRadius: '2px',
    outline: '1px solid var(--border)',
  },
  '.cm-tooltip': {
    border: '1px solid var(--border)',
    backgroundColor: 'var(--popover)',
    borderRadius: '6px',
    color: 'var(--popover-foreground)',
    boxShadow: 'var(--ziegel-shadow-popover)',
    font: '12px var(--font-sans)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete': {
    padding: '4px',
    minWidth: '220px',
    maxWidth: '400px',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    maxHeight: '240px',
    fontFamily: 'var(--font-sans)',
  },
  '.cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
    padding: '4px 8px',
    borderRadius: '4px',
    fontSize: '12.5px',
    lineHeight: '1.35',
  },
  '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete ul li[aria-selected]': {
    background: 'var(--accent)',
    color: 'var(--accent-foreground)',
  },
  '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete-disabled ul li[aria-selected]':
    { background: 'var(--accent)', color: 'var(--muted-foreground)' },
  '.cm-completionMatchedText': {
    color: 'var(--ziegel-link)',
    fontWeight: '600',
    textDecoration: 'none',
  },
  '.cm-completionDetail': {
    marginLeft: 'auto',
    fontSize: '11px',
    fontStyle: 'normal',
    color: 'var(--muted-foreground)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    maxWidth: '200px',
  },
  '.cm-tooltip.cm-completionInfo': {
    padding: '0',
    border: '1px solid var(--border)',
    backgroundColor: 'var(--popover)',
    color: 'var(--popover-foreground)',
    borderRadius: '6px',
    boxShadow: 'var(--ziegel-shadow-popover)',
    whiteSpace: 'normal',
  },
});
