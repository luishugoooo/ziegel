export const PROOFREADER_LANGUAGES = [
  'de-DE',
  'en-GB',
  'en-US',
  'fr-FR',
] as const;
export type Language = (typeof PROOFREADER_LANGUAGES)[number];
export type English = 'en-US' | 'en-GB';

export const languageNames: Record<Language, string> = {
  'en-GB': 'English (UK)',
  'en-US': 'English (US)',
  'de-DE': 'German',
  'fr-FR': 'French',
};

export interface DocumentProofreading {
  language?: Language | 'off';
  ignored?: string[];
}

export interface WorkspaceProofreading {
  words?: string[];
  documents?: Record<string, DocumentProofreading>;
}

export interface DocumentScope {
  workspaceId: string;
  path: string;
}

export type DictionaryScope = { workspaceId?: string; path?: string };
export type ProofreadingChange =
  | { kind: 'english'; value: English }
  | {
      kind: 'language';
      document: DocumentScope;
      value: Language | 'off' | 'auto';
    }
  | {
      kind: 'words';
      scope: DictionaryScope;
      add?: string[];
      remove?: string[];
    };

export function isLanguage(value: unknown): value is Language {
  return PROOFREADER_LANGUAGES.some((code) => code === value);
}

export function declaredLanguage(
  tag: string | null | undefined,
  english: English,
): Language | undefined {
  const [base, region] =
    tag?.trim().toLowerCase().replace(/_/g, '-').split('-') ?? [];
  if (base === 'de') return 'de-DE';
  if (base === 'fr') return 'fr-FR';
  if (base === 'en')
    return region === 'gb' ? 'en-GB' : region === 'us' ? 'en-US' : english;
}

export function documentProofreading(
  state: Pick<
    import('./ipc').SpellcheckState,
    'workspaces' | 'english' | 'activeLanguages'
  >,
  scope: DocumentScope,
  declaration?: string | null,
) {
  const workspace = state.workspaces[scope.workspaceId];
  const document = workspace?.documents?.[scope.path];
  const selection = document?.language ?? 'auto';
  const normalizedDeclaration = declaration?.trim() || undefined;
  const declared = declaredLanguage(normalizedDeclaration, state.english);
  const unsupportedDeclaration =
    normalizedDeclaration && !declared ? normalizedDeclaration : undefined;
  const automatic = unsupportedDeclaration
    ? undefined
    : (declared ??
      (state.activeLanguages.length === 1
        ? state.activeLanguages[0]
        : undefined));
  const disabled =
    selection === 'off' ||
    (selection === 'auto' && Boolean(unsupportedDeclaration));
  return {
    selection,
    declared,
    unsupportedDeclaration,
    automatic,
    disabled,
    language:
      selection === 'auto'
        ? automatic
        : selection === 'off'
          ? undefined
          : selection,
    words: workspace?.words ?? [],
    ignored: document?.ignored ?? [],
  };
}
