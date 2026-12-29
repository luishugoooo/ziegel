import {
  type CitationForm,
  matchRanges,
  referenceAuthors,
} from '@ziegel/editor/citations';
import type { SourceItem } from '@ziegel/shared';
import { Fragment } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  type TextStyle,
  View,
} from 'react-native';
import { useTheme } from '../theme';
import type { ResolvedCommentSource } from '../workspace/commentCitations';
import { pdfFiles } from '../workspace/workspace';
import { Icon } from './Icon';

const MONO_FONT = Platform.select({ ios: 'Menlo', default: 'monospace' });
const DISMISS_HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 } as const;

function MatchedText({
  text,
  query,
  matchStyle,
}: {
  text: string;
  query: string;
  matchStyle: TextStyle;
}) {
  const ranges = matchRanges(query, text);
  if (ranges.length === 0) return <>{text}</>;
  const last = ranges[ranges.length - 1];
  return (
    <>
      {ranges.map((range, index) => {
        const previousEnd = ranges[index - 1]?.to ?? 0;
        return (
          <Fragment key={`${range.from}-${range.to}`}>
            {text.slice(previousEnd, range.from)}
            <Text style={matchStyle}>{text.slice(range.from, range.to)}</Text>
          </Fragment>
        );
      })}
      {text.slice(last.to)}
    </>
  );
}

function PaperCitationRow({
  source,
  query,
  allowInText,
  onCite,
}: {
  source: SourceItem;
  query: string;
  allowInText: boolean;
  onCite: (source: SourceItem, form: CitationForm) => void;
}) {
  const theme = useTheme();
  const authors = referenceAuthors(source);
  const matchStyle: TextStyle = {
    color: theme.foreground,
    fontWeight: '600',
  };

  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Cite ${source.title}`}
        onPress={() => onCite(source, 'parenthetical')}
        style={({ pressed }) => [
          styles.rowMain,
          pressed && { backgroundColor: theme.accent },
        ]}
      >
        <Text
          numberOfLines={1}
          style={[styles.rowTitle, { color: theme.foreground }]}
        >
          <MatchedText
            text={source.title}
            query={query}
            matchStyle={matchStyle}
          />
        </Text>
        <Text
          numberOfLines={1}
          style={[styles.rowMeta, { color: theme.mutedForeground }]}
        >
          <Text style={[styles.citekey, { color: theme.link }]}>
            @
            <MatchedText
              text={source.citekey}
              query={query}
              matchStyle={matchStyle}
            />
          </Text>
          {authors ? (
            <>
              {' · '}
              <MatchedText
                text={authors}
                query={query}
                matchStyle={matchStyle}
              />
            </>
          ) : null}
          {source.year ? (
            <>
              {' · '}
              <MatchedText
                text={source.year}
                query={query}
                matchStyle={matchStyle}
              />
            </>
          ) : null}
        </Text>
      </Pressable>
      {allowInText ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`In-text citation for ${source.title}`}
          onPress={() => onCite(source, 'intext')}
          style={({ pressed }) => [
            styles.inTextButton,
            {
              borderColor: theme.border,
              backgroundColor: pressed ? theme.accent : theme.background,
            },
          ]}
        >
          <Text style={[styles.inTextLabel, { color: theme.foreground }]}>
            In-text
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function InlinePaperSuggestions({
  sources,
  query,
  allowInText,
  onCite,
  onDismiss,
}: {
  sources: readonly SourceItem[];
  query: string;
  allowInText: boolean;
  onCite: (source: SourceItem, form: CitationForm) => void;
  onDismiss: () => void;
}) {
  const theme = useTheme();
  return (
    <View
      style={[
        styles.inlineCard,
        {
          backgroundColor: theme.background,
          borderColor: theme.border,
        },
      ]}
    >
      <View style={[styles.inlineHeader, { borderBottomColor: theme.border }]}>
        <Text style={[styles.inlineTitle, { color: theme.mutedForeground }]}>
          Cite paper
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss paper suggestions"
          hitSlop={DISMISS_HIT_SLOP}
          onPress={onDismiss}
          style={styles.inlineDismiss}
        >
          <Icon name="xmark" size={12} color={theme.mutedForeground} />
        </Pressable>
      </View>
      <ScrollView
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        style={styles.inlineList}
        contentContainerStyle={styles.listContent}
      >
        {sources.length > 0 ? (
          sources.map((source) => (
            <PaperCitationRow
              key={source.id}
              source={source}
              query={query}
              allowInText={allowInText}
              onCite={onCite}
            />
          ))
        ) : (
          <Text style={[styles.emptyText, { color: theme.mutedForeground }]}>
            No matching papers.
          </Text>
        )}
      </ScrollView>
    </View>
  );
}

export function PaperPickerPanel({
  query,
  onChangeQuery,
  sources,
  allowInText,
  onCite,
}: {
  query: string;
  onChangeQuery: (value: string) => void;
  sources: readonly SourceItem[];
  allowInText: boolean;
  onCite: (source: SourceItem, form: CitationForm) => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.pickerPanel}>
      <View
        style={[
          styles.searchBox,
          {
            backgroundColor: theme.background,
            borderColor: theme.input,
          },
        ]}
      >
        <Icon name="magnifyingglass" size={14} color={theme.mutedForeground} />
        <TextInput
          autoFocus
          value={query}
          onChangeText={onChangeQuery}
          placeholder="Search papers…"
          placeholderTextColor={theme.mutedForeground}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="search"
          onSubmitEditing={() => {
            if (query.trim() && sources[0]) {
              onCite(sources[0], 'parenthetical');
            }
          }}
          style={[styles.searchInput, { color: theme.foreground }]}
        />
        {query.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            hitSlop={DISMISS_HIT_SLOP}
            onPress={() => onChangeQuery('')}
            style={styles.clearButton}
          >
            <Icon name="xmark" size={12} color={theme.mutedForeground} />
          </Pressable>
        ) : null}
      </View>

      <View style={styles.listContent}>
        {sources.length > 0 ? (
          sources.map((source) => (
            <PaperCitationRow
              key={source.id}
              source={source}
              query={query}
              allowInText={allowInText}
              onCite={onCite}
            />
          ))
        ) : (
          <Text style={[styles.emptyText, { color: theme.mutedForeground }]}>
            No matching papers.
          </Text>
        )}
      </View>
    </View>
  );
}

export function CitedPaperChips({
  items,
  onOpen,
}: {
  items: readonly ResolvedCommentSource[];
  onOpen?: (item: ResolvedCommentSource) => void;
}) {
  const theme = useTheme();
  if (items.length === 0) return null;
  return (
    <View style={styles.chipsRow}>
      {items.map((item) => {
        const canOpen = Boolean(onOpen && pdfFiles(item.source).length > 0);
        return (
          <Pressable
            key={`${item.source.id}:${item.page ?? ''}`}
            accessibilityRole={canOpen ? 'button' : 'text'}
            accessibilityLabel={
              canOpen ? `Open ${item.source.title}` : item.source.title
            }
            disabled={!canOpen}
            onPress={() => onOpen?.(item)}
            style={({ pressed }) => [
              styles.citedChip,
              {
                backgroundColor: pressed ? theme.accent : theme.sidebar,
                borderColor: theme.border,
              },
            ]}
          >
            <Icon name="book" size={12} color={theme.link} />
            <Text
              numberOfLines={1}
              style={[styles.citedChipText, { color: theme.foreground }]}
            >
              {item.label}
            </Text>
            {canOpen ? (
              <Icon
                name="chevron.right"
                size={10}
                color={theme.mutedForeground}
              />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  pickerPanel: {
    gap: 10,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 40,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderRadius: 7,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 8,
  },
  clearButton: {
    padding: 4,
  },
  inlineCard: {
    borderWidth: 1,
    borderRadius: 8,
    overflow: 'hidden',
  },
  inlineHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 10,
    paddingRight: 8,
    height: 30,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  inlineTitle: {
    fontSize: 12,
    fontWeight: '500',
  },
  inlineDismiss: {
    padding: 4,
  },
  inlineList: {
    maxHeight: 220,
  },
  listContent: {
    padding: 4,
    gap: 2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    minHeight: 48,
    justifyContent: 'center',
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    gap: 2,
  },
  rowTitle: {
    fontSize: 14,
    fontWeight: '500',
    lineHeight: 19,
  },
  rowMeta: {
    fontSize: 12,
    lineHeight: 16,
  },
  citekey: {
    fontFamily: MONO_FONT,
  },
  inTextButton: {
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inTextLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  emptyText: {
    fontSize: 13,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  chipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  citedChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 30,
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: '100%',
  },
  citedChipText: {
    fontSize: 12,
    fontWeight: '500',
    flexShrink: 1,
  },
});
