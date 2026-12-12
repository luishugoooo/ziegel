import { masterThesisPattern } from './import-normalize.js';
import type { SourceType } from './types.js';

const zoteroItemTypes = new Map<string, SourceType>([
  ['journalArticle', 'article'],
  ['magazineArticle', 'magazine'],
  ['newspaperArticle', 'newspaper'],
  ['dataset', 'dataset'],
  ['computerProgram', 'software'],
  ['conferencePaper', 'inproceedings'],
  ['book', 'book'],
  ['bookSection', 'incollection'],
  ['dictionaryEntry', 'incollection'],
  ['encyclopediaArticle', 'incollection'],
  ['thesis', 'phdthesis'],
  ['report', 'techreport'],
  ['standard', 'standard'],
  ['statute', 'techreport'],
  ['bill', 'techreport'],
  ['patent', 'patent'],
  ['hearing', 'techreport'],
  ['preprint', 'preprint'],
  ['manuscript', 'preprint'],
  ['webpage', 'webpage'],
  ['blogPost', 'webpage'],
  ['forumPost', 'webpage'],
  ['podcast', 'webpage'],
  ['videoRecording', 'webpage'],
  ['tvBroadcast', 'webpage'],
  ['radioBroadcast', 'webpage'],
]);

export function mapZoteroItemType(
  typeName: string,
  thesisType?: string,
): SourceType {
  if (
    typeName === 'thesis' &&
    thesisType &&
    masterThesisPattern.test(thesisType)
  )
    return 'mastersthesis';
  return zoteroItemTypes.get(typeName) ?? 'misc';
}

export function normalizeZoteroYear(
  dateValue: string | undefined,
): string | undefined {
  if (!dateValue) return undefined;
  return dateValue.match(/\b(\d{4})\b/)?.[1];
}
