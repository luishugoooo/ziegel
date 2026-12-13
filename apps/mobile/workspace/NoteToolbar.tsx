import type { EditorView } from '@codemirror/view';
import {
  applyMarkdownCitationChoice,
  type CitationForm,
  formatMarkdownCitation,
  insertCitationText,
  type MarkdownCitationContext,
  rankFuzzy,
  rankSources,
  referenceAuthors,
} from '@ziegel/editor/citations';
import { redo, redoDepth, undo, undoDepth } from '@ziegel/editor/core';
import {
  canInsertNoteImage,
  formatNoteImage,
  formatNoteImageInsert,
  insertHighlight,
  markdownFormatting,
  type markdownFormattingState,
  matchingNoteOptions,
  type NoteContext,
  noteContext,
  sourcePageLabel,
} from '@ziegel/editor/markdown';
import { formatNoteLink } from '@ziegel/editor/markdown/syntax';
import { canEmbedHighlight, type SourceItem } from '@ziegel/shared';
import {
  AtSign,
  Bold,
  Code,
  Highlighter,
  ImagePlus,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Link,
  NotebookText,
  Redo2,
  Strikethrough,
  Undo2,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { device } from './bridge';
import type { Project } from './project';
import { Tool } from './ui';

const formats = [
  ['bold', Bold, 'Bold'],
  ['italic', Italic, 'Italic'],
  ['strike', Strikethrough, 'Strikethrough'],
  ['code', Code, 'Inline code'],
  ['link', Link, 'Link'],
  ['indent', IndentIncrease, 'Indent'],
  ['outdent', IndentDecrease, 'Outdent'],
] as const;
type Panel = 'Cite' | 'Insert highlight' | 'Link note';
interface Props {
  project: Project;
  view: EditorView;
  context: NoteContext;
  marks: ReturnType<typeof markdownFormattingState>;
  cite: MarkdownCitationContext | null;
  dismiss: () => void;
}

export function NoteToolbar({
  project,
  view,
  context,
  marks,
  cite,
  dismiss,
}: Props) {
  const [panel, setPanel] = useState<Panel>();
  const [query, setQuery] = useState('');
  const active = panel ?? (cite ? 'Cite' : undefined);
  const filter = panel ? query : (cite?.query ?? '');
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!active) return;
    function close() {
      dismiss();
      setPanel(undefined);
      setQuery('');
    }
    function back(event: Event) {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      if (document.querySelector('dialog[open]')) return;
      event.stopImmediatePropagation();
      close();
    }
    view.dom.addEventListener('pointerdown', close);
    window.addEventListener('keydown', back, true);
    window.addEventListener('ziegel-back', back, true);
    return () => {
      view.dom.removeEventListener('pointerdown', close);
      window.removeEventListener('keydown', back, true);
      window.removeEventListener('ziegel-back', back, true);
    };
  }, [active, view, dismiss]);

  function toggle(next?: Panel) {
    const opening = next && next !== active ? next : undefined;
    dismiss();
    flushSync(() => {
      setPanel(opening);
      setQuery('');
    });
    if (opening) search.current?.focus({ preventScroll: true });
  }
  function run(command: (view: EditorView) => boolean) {
    toggle();
    command(view);
    view.focus();
  }
  function insert(
    text: string,
    range: { from: number; to: number } = view.state.selection.main,
  ) {
    if (insertCitationText(view, range.from, range.to, text)) {
      toggle();
      view.focus();
    }
  }
  function citation(source: SourceItem, form: CitationForm) {
    if (!cite) return insert(formatMarkdownCitation(source.citekey, form));
    const replacement = applyMarkdownCitationChoice(cite, source.citekey, form);
    if (replacement) insert(replacement.insert, replacement);
  }
  async function image() {
    toggle();
    try {
      const file = await device.pick('png');
      if (!file || !view.dom.isConnected || view.state.readOnly) return;
      const pos = view.state.selection.main.head;
      const path = view.state.field(noteContext).notePath;
      if (!path || !canInsertNoteImage(view.state, pos)) {
        project.fail('Place the cursor in the note to insert an image.');
        return;
      }
      const asset = project.importNoteImage(file);
      const markdown = formatNoteImage(path, asset, file.name);
      insert(formatNoteImageInsert(view.state, pos, [markdown]), {
        from: pos,
        to: pos,
      });
    } catch (error) {
      project.fail(error);
    }
  }
  function results() {
    if (active === 'Cite') {
      return rankSources(context.sources, filter)
        .slice(0, 100)
        .map((s) => (
          <div className="row" key={s.id}>
            <button
              type="button"
              className="entry"
              onClick={() => citation(s, 'parenthetical')}
            >
              <span>
                {s.title}
                <small>
                  {[`@${s.citekey}`, referenceAuthors(s), s.year]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
              </span>
            </button>
            {!cite?.inGroup && (
              <button type="button" onClick={() => citation(s, 'intext')}>
                In-text
              </button>
            )}
          </div>
        ));
    }
    if (active === 'Link note') {
      return matchingNoteOptions(context.noteOptions, filter)
        .slice(0, 100)
        .map(({ note, detail }) => (
          <button
            type="button"
            className="entry"
            key={note.path}
            onClick={() => insert(formatNoteLink(note))}
          >
            <span>
              {note.title}
              {detail && <small>{detail}</small>}
            </span>
          </button>
        ));
    }
    const rows = context.sources.flatMap((source) =>
      source.highlights.filter(canEmbedHighlight).map((h) => ({ source, h })),
    );
    return rankFuzzy(
      rows,
      filter,
      ({ source, h }) => [
        source.title,
        source.citekey,
        referenceAuthors(source),
        source.year,
        h.text,
        h.annotation,
        h.section,
      ],
      100,
    ).map(({ source, h }) => (
      <button
        type="button"
        className="entry"
        key={h.id}
        onClick={() => {
          toggle();
          insertHighlight(view, h.id);
        }}
      >
        <span>
          {h.text || h.annotation}
          <small>
            {sourcePageLabel(undefined, context.pageLabels, source, h)}
          </small>
        </span>
      </button>
    ));
  }
  const items = active && results();
  return (
    <>
      {active && (
        <div className="note-picker">
          <div className="row">
            {panel ? (
              <input
                ref={search}
                type="search"
                placeholder={panel}
                aria-label={panel}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            ) : (
              <strong>Cite</strong>
            )}
            <Tool icon={X} label="Close suggestions" onClick={() => toggle()} />
          </div>
          <div className="note-results">
            {items?.length ? items : <small>No matches</small>}
          </div>
        </div>
      )}
      <div
        className="row bar tools"
        role="toolbar"
        aria-label="Format note"
        onMouseDown={(event) => event.preventDefault()}
      >
        <Tool
          icon={AtSign}
          label="Cite"
          active={active === 'Cite'}
          onClick={() => toggle('Cite')}
        />
        <Tool
          icon={Highlighter}
          label="Insert highlight"
          active={active === 'Insert highlight'}
          onClick={() => toggle('Insert highlight')}
        />
        <Tool
          icon={NotebookText}
          label="Link note"
          active={active === 'Link note'}
          onClick={() => toggle('Link note')}
        />
        {formats.map(([key, icon, label]) => (
          <Tool
            key={key}
            icon={icon}
            label={label}
            active={
              key === 'indent' || key === 'outdent' ? undefined : marks[key]
            }
            onClick={() => run(markdownFormatting[key])}
          />
        ))}
        <Tool icon={ImagePlus} label="Insert PNG" onClick={image} />
        <Tool
          icon={Undo2}
          label="Undo note edit"
          disabled={!undoDepth(view.state)}
          onClick={() => run(undo)}
        />
        <Tool
          icon={Redo2}
          label="Redo note edit"
          disabled={!redoDepth(view.state)}
          onClick={() => run(redo)}
        />
      </div>
    </>
  );
}
