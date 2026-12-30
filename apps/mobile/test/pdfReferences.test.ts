import { describe, expect, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import type { SourceItem } from '@ziegel/shared';
import { pdfIndex } from '../../../packages/shared/test/fixtures';
import { matchReferenceCandidates } from '../src/workspace/referenceMatch';
import { decodePdfIndex } from '../workspace/pdf-index';

test('only accepts a valid Nosco index for this PDF', async () => {
  const hash = 'a'.repeat(64);
  const index = pdfIndex(hash, 2);
  const decode = (value: unknown) =>
    decodePdfIndex(
      new Uint8Array(gzipSync(JSON.stringify(value))),
      hash,
      new AbortController().signal,
    );
  expect(await decode(index)).toEqual(index);
  for (const patch of [
    { sha256: 'b'.repeat(64) },
    { version: 3 },
    { engine: 'inspect' },
    { document: { ...index.document, body: 'invalid' } },
  ])
    await expect(decode({ ...index, ...patch })).rejects.toThrow();
});

describe('matchReferenceCandidates', () => {
  const sources: SourceItem[] = [
    {
      id: 'src-open',
      title: 'Currently Open Paper',
      type: 'article',
      citekey: 'open2026',
      authors: [{ kind: 'person', first: 'Ada', last: 'Lovelace' }],
      year: '2026',
      doi: '10.1000/open',
      tags: [],
      collectionIds: [],
      highlights: [],
      attachments: [
        {
          kind: 'pdf',
          path: 'sources/open.pdf',
          name: 'open.pdf',
          sha256: 'a'.repeat(64),
        },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'src-vaswani',
      title: 'Attention Is All You Need',
      type: 'inproceedings',
      citekey: 'vaswani2017',
      authors: [{ kind: 'person', first: 'Ashish', last: 'Vaswani' }],
      year: '2017',
      arxivId: '1706.03762',
      tags: [],
      collectionIds: [],
      highlights: [],
      attachments: [
        {
          kind: 'pdf',
          path: 'sources/vaswani.pdf',
          name: 'vaswani.pdf',
          sha256: 'b'.repeat(64),
        },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'src-smith',
      title: 'Situated Cognition in Modern Research',
      type: 'article',
      citekey: 'smith2021',
      authors: [{ kind: 'person', first: 'Jane', last: 'Smith' }],
      year: '2021',
      doi: '10.3102/0013189X21999999',
      tags: [],
      collectionIds: [],
      highlights: [],
      attachments: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];

  test('matches workspace sources by arXiv/DOI, excludes current source, and flags PDF availability', () => {
    const matches = matchReferenceCandidates(
      [
        {
          schema_version: 2,
          arxiv_id: '1706.03762',
        },
        { schema_version: 2, doi: '10.3102/0013189X21999999' },
        { schema_version: 2, doi: '10.1000/open' },
        { schema_version: 2, title: 'Unmatched External Paper' },
      ],
      sources,
      'src-open',
    );

    expect(matches).toEqual([
      {
        sourceId: 'src-vaswani',
        title: 'Attention Is All You Need',
        hasPdf: true,
        attachmentLabel: 'PDF',
      },
      {
        sourceId: 'src-smith',
        title: 'Situated Cognition in Modern Research',
        hasPdf: false,
        attachmentLabel: undefined,
      },
      null,
      null,
    ]);
  });
});
