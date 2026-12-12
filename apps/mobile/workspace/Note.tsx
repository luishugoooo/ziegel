import {
  parseZiegelUrl,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import { Eye, PenLine, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import type { Project } from './project';
import type { Jump } from './Reader';
import { colors, Tool } from './ui';

interface Props {
  project: Project;
  reveal?: { id: string };
  id: string;
  open: (s: SourceItem, jump?: Jump, hash?: string) => void;
  annotate: (h: SourceHighlight) => void;
  close: () => void;
}
export function Note({ project, id, open, annotate, close, reveal }: Props) {
  const [edit, setEdit] = useState(false),
    [citing, setCiting] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const card = useRef<HTMLElement>(null);
  const note = project.notes.get(id);
  useEffect(() => {
    if (!reveal || !note) return;
    setEdit(false);
    setCiting(false);
    const frame = requestAnimationFrame(() => {
      card.current?.scrollIntoView({ block: 'center' });
      card.current?.animate(
        [
          { outline: '2px solid var(--primary)' },
          { outline: '2px solid transparent' },
        ],
        { duration: 1400 },
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [reveal, note]);
  const sources = project.projection?.project.sources ?? [];
  const value = note?.text.toString() ?? '';
  const byId = new Map(
    sources.flatMap((s) => s.highlights.map((h) => [h.id, { s, h }] as const)),
  );
  function cite(source: SourceItem) {
    const el = input.current;
    if (!el) return;
    const start = el.selectionStart,
      insert = `[@${source.citekey}]`;
    project.text(
      id,
      value.slice(0, start) + insert + value.slice(el.selectionEnd),
    );
    setCiting(false);
    el.focus();
    requestAnimationFrame(() =>
      el.setSelectionRange(start + insert.length, start + insert.length),
    );
  }
  function prose(text: string, key: number) {
    return (
      <Markdown
        key={key}
        skipHtml
        urlTransform={(url) =>
          parseZiegelUrl(url) || url.startsWith('cite:') ? url : ''
        }
        components={{
          img: () => null,
          a: ({ href, children }) => {
            const link = parseZiegelUrl(href ?? '');
            const source = sources.find((s) =>
              link ? s.id === link.sourceId : href === `cite:${s.citekey}`,
            );
            const h = source?.highlights.find(
              (item) => item.id === link?.highlightId,
            );
            const page = h?.anchor.kind === 'pdf' ? h.anchor.page : link?.page;
            return source ? (
              <button
                type="button"
                className="link"
                onClick={() =>
                  open(
                    source,
                    page ? { page, highlight: h?.id } : undefined,
                    h?.attachmentSha256 ?? link?.attachmentSha256,
                  )
                }
              >
                {children}
              </button>
            ) : (
              children
            );
          },
        }}
      >
        {text.replace(
          /(^|[\s[(])@([\w:-]+(?:\.[\w:-]+)*)/g,
          (_, prefix, key) => `${prefix}[@${key}](cite:${key})`,
        )}
      </Markdown>
    );
  }
  function preview() {
    const blocks: ReactNode[] = [];
    let start = 0;
    for (const embed of scanHighlightEmbeds(value)) {
      blocks.push(prose(value.slice(start, embed.start), start));
      const item = byId.get(embed.id);
      if (!item)
        blocks.push(
          <small key={`missing${embed.start}`}>Highlight unavailable</small>,
        );
      else {
        const { s, h } = item;
        const page = h.anchor.kind === 'pdf' ? h.anchor.page : 1;
        blocks.push(
          <article
            ref={reveal?.id === embed.id ? card : undefined}
            key={`card${embed.start}`}
            style={{
              borderColor: colors[h.color],
              backgroundColor: `${colors[h.color]}14`,
            }}
          >
            <button
              type="button"
              className="link"
              onClick={() =>
                open(s, { page, highlight: h.id }, h.attachmentSha256)
              }
            >
              p. {page} ↗
            </button>
            <div>{h.text}</div>
            <button
              type="button"
              className="comment"
              onClick={() => annotate(h)}
            >
              {h.annotation ||
                (project.writable ? 'Add comment' : 'View annotation')}
            </button>
          </article>,
        );
      }
      start = embed.end;
    }
    blocks.push(prose(value.slice(start), start));
    return blocks;
  }
  return (
    <section className="note">
      <header>
        <strong>Note</strong>
        {edit && (
          <button type="button" onClick={() => setCiting(!citing)}>
            Cite
          </button>
        )}
        {project.writable && (
          <Tool
            icon={edit ? Eye : PenLine}
            label={edit ? 'Preview' : 'Edit Markdown'}
            onClick={() => {
              setCiting(false);
              setEdit(!edit);
            }}
          />
        )}
        <Tool icon={X} label="Close note" onClick={close} />
      </header>
      {citing && (
        <div className="listing">
          {sources.map((s) => (
            <button type="button" key={s.id} onClick={() => cite(s)}>
              @{s.citekey} · {s.title}
            </button>
          ))}
        </div>
      )}
      {!note ? (
        <p>Waiting for this note to sync…</p>
      ) : edit ? (
        <textarea
          aria-label="Markdown"
          ref={input}
          value={value}
          readOnly={!project.writable}
          onChange={(e) => project.text(id, e.target.value)}
        />
      ) : (
        <div className="prose">{preview()}</div>
      )}
    </section>
  );
}
