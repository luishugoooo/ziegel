import type {
  CitationForm,
  MarkdownCitationContext,
} from '@ziegel/editor/citations';
import {
  canEmbedHighlight,
  type HighlightColor,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import { sourceDraft, sourceInput } from '@ziegel/ui/source-draft';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  type TextInputInstance,
  type TextInputSelectionChangeEvent,
  View,
} from 'react-native';
import type { Jump, Session } from '../api';
import { device } from '../device';
import { useTheme } from '../theme';
import {
  activeCommentMention,
  estimateSelectionAfterEdit,
  insertCommentCitation,
  type ResolvedCommentSource,
  rankCommentSources,
  resolvedCommentSources,
  type TextSelection,
} from '../workspace/commentCitations';
import { useWorkspace } from '../workspace/useWorkspace';
import type { Workspace } from '../workspace/workspace';
import { Icon } from './Icon';
import {
  CitedPaperChips,
  InlinePaperSuggestions,
  PaperPickerPanel,
} from './PaperCitationPicker';
import {
  CheckboxRow,
  Field,
  HighlightSwatches,
  IconButton,
  PrimaryButton,
  SheetModal,
} from './Ui';

const CITE_HIT_SLOP = { top: 6, bottom: 6, left: 6, right: 6 } as const;

export function LoginSheet({
  onDone,
  onClose,
}: {
  onDone: (session: Session) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit() {
    if (busy) return;
    const trimmedEmail = email.trim();
    if (!trimmedEmail) return;
    setBusy(true);
    setError('');
    try {
      if (!sent) {
        await device.code(trimmedEmail);
        setSent(true);
      } else {
        const cleanedCode = code.trim();
        if (!/^[0-9]{6}$/.test(cleanedCode)) {
          setError('Enter the 6-digit sign-in code.');
          return;
        }
        onDone(await device.login(trimmedEmail, cleanedCode));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <SheetModal title="Ziegel Sync" onClose={onClose}>
      {error ? (
        <Text style={[styles.inlineError, { color: theme.destructive }]}>
          {error}
        </Text>
      ) : null}
      <Field
        label="Email"
        theme={theme}
        value={email}
        onChangeText={setEmail}
        editable={!sent && !busy}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="email-address"
        textContentType="emailAddress"
        placeholder="name@university.edu"
        returnKeyType={sent ? 'next' : 'go'}
        onSubmitEditing={() => {
          if (!sent) void submit();
        }}
      />
      {sent ? (
        <Field
          label="Sign-in code"
          theme={theme}
          value={code}
          onChangeText={setCode}
          editable={!busy}
          keyboardType="number-pad"
          textContentType="oneTimeCode"
          placeholder="6-digit code"
          autoFocus
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
        />
      ) : null}
      <PrimaryButton
        title={busy ? 'Working…' : sent ? 'Sign in' : 'Email sign-in code'}
        disabled={busy || !email.trim()}
        onPress={() => void submit()}
      />
    </SheetModal>
  );
}

export function NameSheet({
  title,
  placeholder = 'Name',
  onSave,
  onClose,
}: {
  title: string;
  placeholder?: string;
  onSave: (name: string) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [name, setName] = useState('');
  const [error, setError] = useState('');

  function submit() {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      onSave(trimmed);
      onClose();
    } catch (error) {
      setError(String(error));
    }
  }

  return (
    <SheetModal title={title} onClose={onClose}>
      {error ? <Text style={{ color: theme.destructive }}>{error}</Text> : null}
      <Field
        label="Name"
        theme={theme}
        value={name}
        onChangeText={setName}
        placeholder={placeholder}
        autoFocus
        returnKeyType="done"
        onSubmitEditing={submit}
      />
      <PrimaryButton title="Create" disabled={!name.trim()} onPress={submit} />
    </SheetModal>
  );
}

export function MetadataSheet({
  workspace,
  source,
  onClose,
}: {
  workspace: Workspace;
  source: SourceItem;
  onClose: () => void;
}) {
  useWorkspace(workspace);
  const theme = useTheme();
  const readOnly = !workspace.writable;
  const [original] = useState(source);
  const initial = useMemo(() => sourceDraft(original), [original]);
  const [title, setTitle] = useState(initial.title);
  const [authorText, setAuthorText] = useState(initial.authorText);
  const [year, setYear] = useState(initial.year);
  const [collections, setCollections] = useState<string[]>([
    ...source.collectionIds,
  ]);
  const allCollections = workspace.projection?.workspace.collections ?? [];

  function save() {
    if (readOnly || !title.trim()) return;
    try {
      const parsed = sourceInput(
        { ...initial, title, authorText, year },
        original,
      );
      workspace.updateSource(
        original,
        {
          title: parsed.title,
          authors: parsed.authors,
          year: year.trim() || undefined,
        },
        collections,
      );
      onClose();
    } catch (error) {
      workspace.fail(error);
    }
  }

  return (
    <SheetModal title="Source details" onClose={onClose}>
      <Field
        label="Title"
        theme={theme}
        value={title}
        onChangeText={setTitle}
        editable={!readOnly}
      />
      <Field
        label="Authors, separated by semicolons"
        theme={theme}
        value={authorText}
        onChangeText={setAuthorText}
        editable={!readOnly}
      />
      <Field
        label="Year"
        theme={theme}
        value={year}
        onChangeText={setYear}
        editable={!readOnly}
      />
      {allCollections.length > 0 ? (
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: theme.mutedForeground }]}>
            Collections
          </Text>
          {allCollections.map((c) => {
            const checked = collections.includes(c.id);
            return (
              <CheckboxRow
                key={c.id}
                label={c.name}
                checked={checked}
                disabled={readOnly}
                onToggle={() =>
                  setCollections((prev) =>
                    checked
                      ? prev.filter((id) => id !== c.id)
                      : [...prev, c.id],
                  )
                }
              />
            );
          })}
        </View>
      ) : null}
      {!readOnly ? (
        <PrimaryButton title="Save" disabled={!title.trim()} onPress={save} />
      ) : null}
    </SheetModal>
  );
}

export function SourceNoteSheet({
  workspace,
  source,
  onShow,
  onClose,
}: {
  workspace: Workspace;
  source: SourceItem;
  onShow: (docId: string) => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [title, setTitle] = useState(source.title);
  const [citation, setCitation] = useState(true);
  const [highlights, setHighlights] = useState(true);

  function submit() {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      onShow(
        workspace.createNote(trimmed, {
          source,
          citation,
          highlights,
        }),
      );
      onClose();
    } catch (error) {
      workspace.fail(error);
    }
  }

  return (
    <SheetModal title="Create note from source" onClose={onClose}>
      <Field
        label="Note title"
        theme={theme}
        value={title}
        onChangeText={setTitle}
        autoFocus
      />
      <CheckboxRow
        label="Include citation"
        checked={citation}
        onToggle={() => setCitation((v) => !v)}
      />
      <CheckboxRow
        label="Include current highlights"
        checked={highlights}
        onToggle={() => setHighlights((v) => !v)}
      />
      <PrimaryButton title="Create" disabled={!title.trim()} onPress={submit} />
    </SheetModal>
  );
}

export function AnnotationSheet({
  workspace,
  highlight,
  confirmDelete = false,
  canvasSupported,
  onShow,
  onOpenSource,
  onClose,
}: {
  workspace: Workspace;
  highlight: SourceHighlight;
  confirmDelete?: boolean;
  canvasSupported: boolean;
  onShow: (docId: string, highlightId: string) => void;
  onOpenSource?: (source: SourceItem, jump?: Jump) => void;
  onClose: () => void;
}) {
  useWorkspace(workspace);
  const theme = useTheme();
  const abortRef = useRef(new AbortController());
  const commentInputRef = useRef<TextInputInstance | null>(null);
  const initialComment = highlight.annotation ?? '';
  const [color, setColor] = useState<HighlightColor>(highlight.color);
  const [comment, setComment] = useState(initialComment);
  const selectionRef = useRef<TextSelection>({
    start: initialComment.length,
    end: initialComment.length,
  });
  const [selection, setSelection] = useState<TextSelection>(
    () => selectionRef.current,
  );
  const [commentFocused, setCommentFocused] = useState(false);
  const [pickingPaper, setPickingPaper] = useState(false);
  const [paperQuery, setPaperQuery] = useState('');
  const [dismissedMentionFrom, setDismissedMentionFrom] = useState<
    number | null
  >(null);
  const pickerContextRef = useRef<{
    selection: TextSelection;
    mention: MarkdownCitationContext | null;
  }>({ selection: selectionRef.current, mention: null });
  const pendingCaretRef = useRef<number | null>(null);
  const caretFrameRef = useRef<number | null>(null);
  const [confirming, setConfirming] = useState(confirmDelete);
  const [adding, setAdding] = useState(false);
  const [selectedDest, setSelectedDest] = useState('');

  useEffect(() => {
    void workspace.prepareCatalog();
    const controller = abortRef.current;
    return () => {
      controller.abort();
      if (caretFrameRef.current !== null) {
        cancelAnimationFrame(caretFrameRef.current);
      }
    };
  }, [workspace]);

  useEffect(() => {
    if (pickingPaper) return;
    const caret = pendingCaretRef.current;
    if (caret === null) return;
    pendingCaretRef.current = null;
    if (caretFrameRef.current !== null) {
      cancelAnimationFrame(caretFrameRef.current);
    }
    caretFrameRef.current = requestAnimationFrame(() => {
      caretFrameRef.current = null;
      commentInputRef.current?.focus();
      commentInputRef.current?.setSelection(caret, caret);
    });
  }, [pickingPaper]);

  const allSources = workspace.projection?.workspace.sources ?? [];
  const source = allSources.find((s) => s.id === highlight.sourceId);

  const activeMention = useMemo(
    () =>
      commentFocused && workspace.writable && allSources.length > 0
        ? activeCommentMention(comment, selection)
        : null,
    [commentFocused, workspace.writable, allSources.length, comment, selection],
  );

  const showInlineSuggestions = Boolean(
    !pickingPaper &&
      activeMention &&
      dismissedMentionFrom !== activeMention.from,
  );

  const inlineSources = useMemo(
    () =>
      showInlineSuggestions && activeMention
        ? rankCommentSources(allSources, activeMention.query, {
            currentSourceId: source?.id,
            positions: workspace.positions,
          })
        : [],
    [
      showInlineSuggestions,
      activeMention,
      allSources,
      source?.id,
      workspace.positions,
    ],
  );

  const pickerSources = useMemo(
    () =>
      pickingPaper
        ? rankCommentSources(allSources, paperQuery, {
            currentSourceId: source?.id,
            positions: workspace.positions,
          })
        : [],
    [pickingPaper, allSources, paperQuery, source?.id, workspace.positions],
  );

  const citedSources = useMemo(
    () => resolvedCommentSources(comment, allSources, workspace.pageLabels),
    [comment, allSources, workspace.pageLabels],
  );

  if (!source) return null;

  const destinations = [
    ...workspace.noteEntries.flatMap((entry) => {
      const text = workspace.noteText(entry.docId);
      if (text === undefined) return [];
      const used = scanHighlightEmbeds(text).some(
        (embed) => embed.id === highlight.id,
      );
      return [
        {
          id: entry.docId,
          kind: 'text' as const,
          title: workspace.noteTitle(entry),
          used,
        },
      ];
    }),
    ...(canvasSupported ? workspace.canvasEntries : []).map((entry) => ({
      id: entry.docId,
      kind: 'canvas' as const,
      title: workspace.canvasTitle(entry),
      used:
        workspace.canvases
          .get(entry.docId)
          ?.toCanvasFile()
          .items.some((item) => item.highlightId === highlight.id) ?? false,
    })),
  ];

  const effectiveDest =
    destinations.find((d) => d.id === selectedDest)?.id ??
    destinations[0]?.id ??
    '';

  function saveChanges() {
    try {
      if (
        source &&
        workspace.writable &&
        (color !== highlight.color || comment !== (highlight.annotation ?? ''))
      ) {
        const current = source.highlights.find(
          (mark) => mark.id === highlight.id,
        );
        if (!current) throw new Error('Highlight unavailable.');
        workspace.highlight(source, {
          ...current,
          ...(color !== highlight.color && { color }),
          ...(comment !== (highlight.annotation ?? '') && {
            annotation: comment,
          }),
          updatedAt: new Date().toISOString(),
        });
      }
      return true;
    } catch (error) {
      workspace.fail(error);
      return false;
    }
  }

  async function addToDestination() {
    if (adding || !effectiveDest) return;
    if (!saveChanges()) return;
    setAdding(true);
    try {
      if (workspace.isCanvas(effectiveDest)) {
        await workspace.embedHighlightInCanvas(
          effectiveDest,
          highlight,
          abortRef.current.signal,
        );
      } else {
        await workspace.embedInNote(
          effectiveDest,
          highlight,
          abortRef.current.signal,
        );
      }
      if (abortRef.current.signal.aborted) return;
      onShow(effectiveDest, highlight.id);
      onClose();
    } catch (error) {
      if (!abortRef.current.signal.aborted) workspace.fail(error);
    } finally {
      setAdding(false);
    }
  }

  function handleCommentChange(nextText: string) {
    const estimated = estimateSelectionAfterEdit(
      comment,
      nextText,
      selectionRef.current,
    );
    selectionRef.current = estimated;
    setSelection(estimated);
    setComment(nextText);
    setDismissedMentionFrom(null);
  }

  function handleCommentSelectionChange(event: TextInputSelectionChangeEvent) {
    const next = event.nativeEvent.selection;
    selectionRef.current = next;
    setSelection((prev) =>
      prev.start === next.start && prev.end === next.end ? prev : next,
    );
  }

  function openPaperPicker() {
    pickerContextRef.current = {
      selection: selectionRef.current,
      mention: activeMention,
    };
    setPaperQuery(activeMention?.query ?? '');
    setPickingPaper(true);
  }

  function closePaperPicker() {
    setPickingPaper(false);
  }

  function citePaper(
    picked: SourceItem,
    form: CitationForm,
    fromPicker: boolean,
  ) {
    const targetSelection = fromPicker
      ? pickerContextRef.current.selection
      : selectionRef.current;
    const targetMention = fromPicker
      ? pickerContextRef.current.mention
      : activeMention;
    const inserted = insertCommentCitation(
      comment,
      targetSelection,
      picked.citekey,
      form,
      targetMention,
    );
    const nextSelection = { start: inserted.caret, end: inserted.caret };
    selectionRef.current = nextSelection;
    setSelection(nextSelection);
    setComment(inserted.text);
    setDismissedMentionFrom(null);
    if (fromPicker) {
      pendingCaretRef.current = inserted.caret;
      setPickingPaper(false);
    } else {
      if (caretFrameRef.current !== null) {
        cancelAnimationFrame(caretFrameRef.current);
      }
      caretFrameRef.current = requestAnimationFrame(() => {
        caretFrameRef.current = null;
        commentInputRef.current?.focus();
        commentInputRef.current?.setSelection(inserted.caret, inserted.caret);
      });
    }
  }

  function openCitedSource(item: ResolvedCommentSource) {
    if (!onOpenSource) return;
    if (!saveChanges()) return;
    onOpenSource(item.source, item.page ? { page: item.page } : undefined);
    onClose();
  }

  if (pickingPaper) {
    return (
      <SheetModal
        title="Cite paper"
        onBack={closePaperPicker}
        onClose={onClose}
      >
        <PaperPickerPanel
          query={paperQuery}
          onChangeQuery={setPaperQuery}
          sources={pickerSources}
          allowInText={!pickerContextRef.current.mention?.inGroup}
          onCite={(picked, form) => citePaper(picked, form, true)}
        />
      </SheetModal>
    );
  }

  return (
    <SheetModal title="Annotation" onClose={onClose}>
      {highlight.text ? (
        <View
          style={[
            styles.quoteBox,
            {
              borderLeftColor: theme.highlights[color],
              backgroundColor: theme.sidebar,
            },
          ]}
        >
          <Text style={[styles.quoteText, { color: theme.foreground }]}>
            {highlight.text}
          </Text>
        </View>
      ) : null}

      {workspace.writable ? (
        <HighlightSwatches color={color} onChange={setColor} />
      ) : null}

      <View style={styles.section}>
        <View style={styles.commentHeader}>
          <Text style={[styles.sectionLabel, { color: theme.mutedForeground }]}>
            Comment
          </Text>
          {workspace.writable && allSources.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Cite paper"
              hitSlop={CITE_HIT_SLOP}
              onPress={openPaperPicker}
              style={({ pressed }) => [
                styles.citeTrigger,
                {
                  borderColor: theme.border,
                  backgroundColor: pressed ? theme.accent : theme.sidebar,
                },
              ]}
            >
              <Icon name="at" size={12} color={theme.link} weight="medium" />
              <Text
                style={[styles.citeTriggerText, { color: theme.foreground }]}
              >
                Cite paper
              </Text>
            </Pressable>
          ) : null}
        </View>
        <TextInput
          ref={commentInputRef}
          value={comment}
          onChangeText={handleCommentChange}
          onSelectionChange={handleCommentSelectionChange}
          onFocus={() => setCommentFocused(true)}
          onBlur={() => setCommentFocused(false)}
          editable={workspace.writable}
          placeholder="Add a comment…"
          placeholderTextColor={theme.mutedForeground}
          multiline
          style={[
            styles.commentInput,
            {
              backgroundColor: theme.background,
              borderColor: theme.input,
              color: theme.foreground,
            },
          ]}
        />
        {showInlineSuggestions && activeMention ? (
          <InlinePaperSuggestions
            sources={inlineSources}
            query={activeMention.query}
            allowInText={!activeMention.inGroup}
            onCite={(picked, form) => citePaper(picked, form, false)}
            onDismiss={() => setDismissedMentionFrom(activeMention.from)}
          />
        ) : (
          <CitedPaperChips
            items={citedSources}
            onOpen={onOpenSource ? openCitedSource : undefined}
          />
        )}
      </View>

      {workspace.writable ? (
        <View style={styles.actionRow}>
          {confirming ? (
            <PrimaryButton
              title="Delete annotation"
              destructive
              onPress={() => {
                try {
                  workspace.highlight(source, highlight, true);
                  onClose();
                } catch (error) {
                  workspace.fail(error);
                }
              }}
            />
          ) : (
            <IconButton
              icon="trash"
              label="Delete annotation"
              destructive
              onPress={() => setConfirming(true)}
            />
          )}
          <View style={{ flex: 1 }} />
          <PrimaryButton
            title="Save"
            onPress={() => {
              if (!saveChanges()) return;
              onClose();
            }}
          />
        </View>
      ) : null}

      {destinations
        .filter((d) => d.used)
        .map((item) => (
          <Pressable
            key={`used-${item.id}`}
            onPress={() => {
              if (!saveChanges()) return;
              onShow(item.id, highlight.id);
              onClose();
            }}
            style={[
              styles.linkRow,
              { backgroundColor: theme.sidebar, borderColor: theme.border },
            ]}
          >
            <Icon
              name={item.kind === 'canvas' ? 'scribble.variable' : 'note.text'}
              size={15}
              color={theme.primary}
            />
            <Text
              numberOfLines={1}
              style={[styles.linkRowText, { color: theme.foreground }]}
            >
              Show in {item.title}
            </Text>
            <Icon
              name="chevron.right"
              size={13}
              color={theme.mutedForeground}
            />
          </Pressable>
        ))}

      {workspace.writable &&
      canEmbedHighlight(highlight) &&
      destinations.length > 0 ? (
        <View style={styles.section}>
          <Text style={[styles.sectionLabel, { color: theme.mutedForeground }]}>
            Add to note or canvas
          </Text>
          <View style={styles.destList}>
            {destinations.map((item) => {
              const active = item.id === effectiveDest;
              return (
                <Pressable
                  key={item.id}
                  onPress={() => setSelectedDest(item.id)}
                  hitSlop={3}
                  style={[
                    styles.destChip,
                    {
                      borderColor: active ? theme.primary : theme.border,
                      backgroundColor: active ? theme.accent : theme.background,
                    },
                  ]}
                >
                  <Icon
                    name={
                      item.kind === 'canvas' ? 'scribble.variable' : 'note.text'
                    }
                    size={13}
                    color={active ? theme.primary : theme.mutedForeground}
                  />
                  <Text
                    numberOfLines={1}
                    style={[styles.destChipText, { color: theme.foreground }]}
                  >
                    {item.title}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <PrimaryButton
            title={adding ? 'Adding…' : 'Add to selected'}
            secondary
            disabled={adding || !effectiveDest}
            onPress={() => void addToDestination()}
          />
        </View>
      ) : null}
    </SheetModal>
  );
}

const styles = StyleSheet.create({
  inlineError: {
    fontSize: 13,
    fontWeight: '500',
  },
  section: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  quoteBox: {
    borderLeftWidth: 3,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 6,
  },
  quoteText: {
    fontSize: 14,
    lineHeight: 20,
  },
  commentHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  citeTrigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 28,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  citeTriggerText: {
    fontSize: 12,
    fontWeight: '500',
  },
  commentInput: {
    minHeight: 88,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 14,
    textAlignVertical: 'top',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  linkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  linkRowText: {
    flex: 1,
    fontSize: 14,
    fontWeight: '500',
  },
  destList: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  destChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 38,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 7,
    borderWidth: 1,
    maxWidth: '100%',
  },
  destChipText: {
    fontSize: 13,
    fontWeight: '500',
    flexShrink: 1,
  },
});
