import {
  attachmentMenuLabel,
  attachmentView,
  canEmbedHighlight,
  formatAuthorName,
  parseSourceAuthor,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import {
  ArrowLeft,
  BookOpen,
  BookPlus,
  ChevronLeft,
  CloudDownload,
  FilePlus2,
  FolderPlus,
  Info,
  NotebookText,
  PanelLeft,
  Pin,
  PinOff,
  Plus,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { device } from './bridge';
import { Note } from './Note';
import {
  collectionTree,
  type Pin as PinKey,
  type Project,
  pdfFiles,
} from './project';
import { type Jump, Reader } from './Reader';
import { Dialog, NameDialog, Swatches, Tool } from './ui';

function Metadata({
  source,
  project,
  close,
}: {
  source: SourceItem;
  project: Project;
  close: () => void;
}) {
  return (
    <Dialog title="Source details" close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const form = new FormData(e.currentTarget);
          const title = String(form.get('title')).trim();
          if (!title) return;
          const authors = String(form.get('authors'));
          project.updateSource(
            source,
            {
              title,
              year: String(form.get('year')).trim() || undefined,
              authors:
                authors === source.authors.map(formatAuthorName).join('; ')
                  ? source.authors
                  : authors
                      .split(';')
                      .map(parseSourceAuthor)
                      .filter((a) => a !== undefined),
            },
            form.getAll('collections').map(String),
          );
          close();
        }}
      >
        <label>
          Title
          <input required name="title" defaultValue={source.title} />
        </label>
        <label>
          Authors, separated by semicolons
          <input
            name="authors"
            defaultValue={source.authors.map(formatAuthorName).join('; ')}
          />
        </label>
        <label>
          Year
          <input name="year" defaultValue={source.year} />
        </label>
        {project.projection?.project.collections.map((c) => (
          <label key={c.id}>
            <input
              type="checkbox"
              name="collections"
              value={c.id}
              defaultChecked={source.collectionIds.includes(c.id)}
            />{' '}
            {c.name}
          </label>
        ))}
        {project.writable && (
          <button type="submit" className="primary">
            Save
          </button>
        )}
      </form>
    </Dialog>
  );
}
function SourceNote({
  source,
  project,
  close,
  show,
}: {
  source: SourceItem;
  project: Project;
  close: () => void;
  show: (id: string) => void;
}) {
  return (
    <Dialog title="Create note from source" close={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const title = String(form.get('title')).trim();
          if (!title) return;
          show(
            project.createNote(title, {
              source,
              citation: form.has('citation'),
              highlights: form.has('highlights'),
            }),
          );
          close();
        }}
      >
        <label>
          Note title
          <input name="title" defaultValue={source.title} required />
        </label>
        <label>
          <input type="checkbox" name="citation" defaultChecked /> Include
          citation
        </label>
        <label>
          <input type="checkbox" name="highlights" defaultChecked /> Include
          current highlights
        </label>
        <button className="primary" type="submit">
          Create
        </button>
      </form>
    </Dialog>
  );
}
function Annotation({
  h,
  confirmDelete,
  project,
  close,
  show,
}: {
  h: SourceHighlight;
  confirmDelete?: boolean;
  project: Project;
  close: () => void;
  show: (id: string) => void;
}) {
  const [color, setColor] = useState(h.color);
  const [comment, setComment] = useState(h.annotation ?? '');
  const [confirm, setConfirm] = useState(confirmDelete);
  const s = project.projection?.project.sources.find(
    (s) => s.id === h.sourceId,
  );
  if (!s) return null;
  const saveChanges = () => {
    if (
      project.writable &&
      (color !== h.color || comment !== (h.annotation ?? ''))
    ) {
      project.highlight(s, {
        ...h,
        color,
        annotation: comment,
        updatedAt: new Date().toISOString(),
      });
    }
  };
  const destinations = project.noteEntries.flatMap((entry) => {
    const doc = project.notes.get(entry.docId);
    if (!doc) return [];
    const text = doc.text.toString();
    const used = scanHighlightEmbeds(text).some((embed) => embed.id === h.id);
    return [
      {
        id: entry.docId,
        title: project.noteTitle(entry),
        used,
      },
    ];
  });
  return (
    <Dialog title="Annotation" close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          saveChanges();
          close();
        }}
      >
        {h.text && <blockquote>{h.text}</blockquote>}
        {project.writable && <Swatches color={color} choose={setColor} />}
        <textarea
          name="comment"
          aria-label="Comment"
          placeholder="Add a comment…"
          value={comment}
          onChange={(event) => setComment(event.target.value)}
          readOnly={!project.writable}
        />
        <div className="row">
          {project.writable &&
            (confirm ? (
              <button
                type="button"
                className="error"
                onClick={() => {
                  project.highlight(s, h, true);
                  close();
                }}
              >
                Delete annotation
              </button>
            ) : (
              <Tool
                icon={Trash2}
                label="Delete annotation"
                onClick={() => setConfirm(true)}
              />
            ))}
          {project.writable && (
            <button type="submit" className="primary">
              Save
            </button>
          )}
        </div>
        {destinations
          .filter((item) => item.used)
          .map((item) => (
            <button
              key={item.id}
              type="button"
              className="entry"
              onClick={() => {
                saveChanges();
                close();
                show(item.id);
              }}
            >
              Show in {item.title}
            </button>
          ))}
        {project.writable &&
          canEmbedHighlight(h) &&
          destinations.length > 0 && (
            <div className="row">
              <select aria-label="Destination note" name="destination">
                {destinations.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={(event) => {
                  const id = String(
                    new FormData(event.currentTarget.form ?? undefined).get(
                      'destination',
                    ),
                  );
                  saveChanges();
                  project.embed(id, h);
                  close();
                  show(id);
                }}
              >
                Add to note
              </button>
            </div>
          )}
      </form>
    </Dialog>
  );
}
const compact = () =>
  window.innerWidth < 900 || window.innerWidth < window.innerHeight;
export function Workspace({
  project: p,
  exit,
}: {
  project: Project;
  exit: () => void;
}) {
  const [sourceId, setSource] = useState(''),
    [note, setNote] = useState(''),
    [jump, setJump] = useState<Jump>();
  const [library, setLibrary] = useState(true),
    [notes, setNotes] = useState(false);
  const [filter, setFilter] = useState(''),
    [collection, setCollection] = useState('');
  const [dialog, setDialog] = useState(''),
    [annotation, setAnnotation] = useState<{
      mark: SourceHighlight;
      deleting?: boolean;
    }>();
  const confirmDelete = useCallback(
    (mark: SourceHighlight) => setAnnotation({ mark, deleting: true }),
    [],
  );
  const [split, setSplit] = useState(40);
  const [reveal, setReveal] = useState<{ id: string }>();
  const container = useRef<HTMLDivElement>(null);
  const data = p.projection?.project;
  const [fileHash, setFileHash] = useState<string>();
  const source = data?.sources.find((s) => s.id === sourceId);
  const files = source ? pdfFiles(source) : [];
  const activeFile = files.find((file) => file.sha256 === fileHash) ?? files[0];
  const open = useCallback(
    (s: SourceItem, j?: Jump, hash?: string, fromNote = false) => {
      const file = pdfFiles(s).find((file) => !hash || file.sha256 === hash);
      if (!file) {
        p.fail('This PDF is unavailable.');
        return;
      }
      setSource(s.id);
      setFileHash(file.sha256);
      setJump(j);
      setLibrary(false);
      if (compact() || (!fromNote && !j && s.id !== sourceId)) setNote('');
    },
    [p, sourceId],
  );
  const openFromNote = useCallback(
    (s: SourceItem, j?: Jump, hash?: string) => open(s, j, hash, true),
    [open],
  );
  const show = useCallback((id: string, highlight?: string) => {
    setReveal(highlight ? { id: highlight } : undefined);
    setNote(id);
    setLibrary(false);
  }, []);
  function back() {
    if (annotation) setAnnotation(undefined);
    else if (dialog) setDialog('');
    else if (note) {
      setNote('');
      if (!source) setLibrary(true);
    } else if (source) {
      setSource('');
      setJump(undefined);
      setLibrary(true);
    } else exit();
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (dialog || annotation || e.defaultPrevented) return;
      if (e.key === 'Escape') back();
      if (e.key === 'n' && (e.ctrlKey || e.metaKey) && source && p.writable) {
        e.preventDefault();
        setDialog('from-source');
      }
    };
    window.addEventListener('keydown', key);
    window.addEventListener('ziegel-back', back);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('ziegel-back', back);
    };
  });
  function pin(key: PinKey) {
    if (!p.session) return null;
    const active = p.pins.includes(key);
    return (
      <Tool
        icon={active ? PinOff : Pin}
        active={active}
        label={active ? 'Unpin' : 'Keep offline'}
        onClick={() => p.togglePin(key)}
      />
    );
  }
  const status = p.saving
    ? 'Saving…'
    : !p.session
      ? 'On this device'
      : p.role === 'viewer'
        ? 'Read only'
        : p.state.status === 'ready'
          ? p.storage.pending.size
            ? 'Syncing…'
            : 'Synced'
          : p.state.status === 'backoff'
            ? 'Offline'
            : p.state.status;
  const term = filter.trim().toLowerCase();
  const ids = data && collection ? collectionTree(data, collection) : null;
  const recent = (s: SourceItem) =>
    Math.max(
      0,
      ...pdfFiles(s).map((file) => p.positions[file.sha256]?.at ?? 0),
    );
  const sources = data?.sources
    .filter(
      (s) =>
        (!ids || s.collectionIds.some((c) => ids.has(c))) &&
        [
          s.title,
          s.year,
          s.citekey,
          ...s.authors.map(formatAuthorName),
          ...s.tags,
        ]
          .join(' ')
          .toLowerCase()
          .includes(term),
    )
    .sort((a, b) => recent(b) - recent(a) || a.title.localeCompare(b.title));
  const wide = !!activeFile || !!note;
  return (
    <main className="workspace">
      {(p.writeError || p.error || p.pinError || 'reason' in p.state) && (
        <button
          type="button"
          className="error"
          onClick={() => {
            if (p.writeError) p.retry();
            else if (p.error) p.fail('');
            else if (p.pinError) void p.fetchPins();
            else p.fail('');
          }}
        >
          {p.writeError ||
            p.error ||
            p.pinError ||
            ('reason' in p.state && p.state.reason)}
        </button>
      )}
      {(library || !wide) && (
        <aside className={wide ? 'side' : ''}>
          <header>
            <Tool label="Projects" icon={ChevronLeft} onClick={exit} />
            <strong>{p.ref.name}</strong>
            {pin('all')}
            {wide && (
              <Tool
                label="Hide library"
                icon={PanelLeft}
                onClick={() => setLibrary(false)}
              />
            )}
          </header>
          <div className="library">
            <div className="row tabs">
              <button
                type="button"
                aria-pressed={!notes}
                onClick={() => setNotes(false)}
              >
                Library
              </button>
              <button
                type="button"
                aria-pressed={notes}
                onClick={() => setNotes(true)}
              >
                Notes
              </button>
              {p.writable && data && (
                <>
                  {notes ? (
                    <span className="tool-spacer" aria-hidden="true" />
                  ) : (
                    <Tool
                      label="New collection"
                      icon={FolderPlus}
                      onClick={() => setDialog('collection')}
                    />
                  )}
                  <Tool
                    label={notes ? 'New note' : 'Import PDF'}
                    icon={notes ? Plus : FilePlus2}
                    onClick={async () => {
                      if (notes) {
                        setDialog('note');
                        return;
                      }
                      const file = await device.pick();
                      if (file) {
                        const id = p.importPdf(file, collection);
                        setSource(id);
                        setFileHash(file.hash);
                        setNote('');
                        setJump(undefined);
                        setLibrary(false);
                      }
                    }}
                  />
                </>
              )}
            </div>
            <input
              type="search"
              placeholder={notes ? 'Find a note' : 'Find a source'}
              aria-label="Search library"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            {!notes && !!data?.collections.length && (
              <div className="row">
                <select
                  aria-label="Collection"
                  value={collection}
                  onChange={(e) => setCollection(e.target.value)}
                >
                  <option value="">All collections</option>
                  {data.collections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                {collection && pin(`collection:${collection}`)}
              </div>
            )}
            {!data ? (
              <p>Waiting for project data…</p>
            ) : notes ? (
              <>
                {!p.noteEntries.length && <p>No notes yet</p>}
                {p.noteEntries.map((e) => {
                  const text = p.notes.get(e.docId)?.text.toString();
                  if (!(text ?? e.name).toLowerCase().includes(term))
                    return null;
                  return (
                    <button
                      type="button"
                      key={e.docId}
                      className="entry"
                      onClick={() => {
                        show(e.docId);
                        if (compact()) setSource('');
                      }}
                    >
                      <NotebookText size={18} />
                      {p.noteTitle(e)}
                    </button>
                  );
                })}
              </>
            ) : (
              <>
                {!sources?.length && (
                  <p>
                    {data.sources.length
                      ? 'No matching sources'
                      : 'Import a PDF to start reading.'}
                  </p>
                )}
                {sources?.map((s) => (
                  <div key={s.id} className="row source">
                    <button
                      type="button"
                      className="entry"
                      aria-pressed={sourceId === s.id}
                      onClick={() => open(s)}
                    >
                      <BookOpen size={18} />
                      <span>
                        {s.title}
                        <small>
                          {[
                            s.authors.map(formatAuthorName).join(', '),
                            s.year,
                            !pdfFiles(s).length ? 'No PDF' : '',
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </small>
                      </span>
                    </button>
                    {pdfFiles(s).length > 0 && pin(`source:${s.id}`)}
                    <Tool
                      icon={Info}
                      label={`Details for ${s.title}`}
                      onClick={() => setDialog(`source:${s.id}`)}
                    />
                  </div>
                ))}
              </>
            )}
          </div>
          <footer>
            {p.downloading ? (
              <>
                <CloudDownload size={16} /> Downloading PDFs…
              </>
            ) : (
              status
            )}
          </footer>
        </aside>
      )}
      {wide && (
        <div className={`panes${note ? ' with-note' : ''}`} ref={container}>
          {source && activeFile && (
            <div className="document">
              <header>
                <Tool
                  label="Back to library"
                  icon={ArrowLeft}
                  onClick={() => {
                    setSource('');
                    setNote('');
                    setLibrary(true);
                  }}
                />
                <Tool
                  label="Toggle library"
                  icon={PanelLeft}
                  onClick={() => setLibrary(!library)}
                />
                {files.length > 1 ? (
                  <select
                    aria-label="PDF attachment"
                    value={activeFile.sha256}
                    onChange={(event) => {
                      setFileHash(event.target.value);
                      setJump(undefined);
                    }}
                  >
                    {files.map((file) => (
                      <option key={file.sha256} value={file.sha256}>
                        {attachmentMenuLabel(source, file)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <strong>{source.title}</strong>
                )}
                {p.session && status !== 'Synced' && <small>{status}</small>}
                {p.writable && (
                  <Tool
                    icon={BookPlus}
                    label="Create note from source"
                    onClick={() => setDialog('from-source')}
                  />
                )}
              </header>
              <Reader
                key={source.id + activeFile.sha256}
                source={attachmentView(source, activeFile.sha256)}
                project={p}
                jump={jump}
                annotate={(mark) => setAnnotation({ mark })}
              />
            </div>
          )}
          {activeFile && note && (
            <button
              type="button"
              aria-label="Resize note"
              className="divider"
              onPointerDown={(e) =>
                e.currentTarget.setPointerCapture(e.pointerId)
              }
              onPointerMove={(e) => {
                const rect = container.current?.getBoundingClientRect();
                if (e.currentTarget.hasPointerCapture(e.pointerId) && rect)
                  setSplit(
                    Math.min(
                      60,
                      Math.max(
                        30,
                        ((rect.right - e.clientX) / rect.width) * 100,
                      ),
                    ),
                  );
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight') setSplit(Math.max(30, split - 5));
                if (e.key === 'ArrowLeft') setSplit(Math.min(60, split + 5));
              }}
            />
          )}
          {note && (
            <div
              className="notepane"
              style={
                {
                  '--split': activeFile ? `${split}%` : '100%',
                } as React.CSSProperties
              }
            >
              <Note
                reveal={reveal}
                key={note}
                id={note}
                project={p}
                confirmDelete={confirmDelete}
                open={openFromNote}
                show={show}
                close={() => {
                  setNote('');
                  if (!source) setLibrary(true);
                }}
              />
            </div>
          )}
        </div>
      )}
      {dialog === 'from-source' && source && (
        <SourceNote
          source={source}
          project={p}
          close={() => setDialog('')}
          show={show}
        />
      )}
      {dialog === 'collection' && (
        <NameDialog
          title="New collection"
          close={() => setDialog('')}
          save={(name) => setCollection(p.collection(name))}
        />
      )}
      {dialog === 'note' && (
        <NameDialog
          title="New note"
          close={() => setDialog('')}
          save={(name) => {
            show(p.createNote(name));
          }}
        />
      )}
      {dialog.startsWith('source:') &&
        data?.sources
          .filter((s) => s.id === dialog.slice(7))
          .map((s) => (
            <Metadata
              key={s.id}
              project={p}
              source={s}
              close={() => setDialog('')}
            />
          ))}
      {annotation && (
        <Annotation
          h={annotation.mark}
          confirmDelete={annotation.deleting}
          project={p}
          close={() => setAnnotation(undefined)}
          show={(id) => show(id, annotation.mark.id)}
        />
      )}
    </main>
  );
}
