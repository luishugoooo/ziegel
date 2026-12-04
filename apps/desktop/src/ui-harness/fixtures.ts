import {
  type Collection,
  createSourceNoteTemplate,
  type NoteSummary,
  type ProjectData,
  type ProjectRegistryEntry,
  type SemanticPdfIndex,
  type SourceHighlight,
  type SourceItem,
  type TypstFileSummary,
  upsertHighlightInMarkdown,
} from '@ziegel/shared';
import { analyzeTypstFile } from '../renderer/src/lib/prose';
import type { ProjectSnapshot, SetupState } from '../shared/ipc';
import { noteLinkSummary } from '../shared/note-links';
import { SAMPLE_PDF_PRIMARY, SAMPLE_PDF_SECONDARY } from './sample-pdf';

export type HarnessScenarioName =
  | 'default'
  | 'empty'
  | 'typst'
  | 'notes'
  | 'pdf'
  | 'welcome'
  | 'setup';

export interface ScenarioTabSeed {
  kind: 'library' | 'reader' | 'source' | 'note' | 'typst' | 'typst-preview';
  sourceId?: string;
  notePath?: string;
  filePath?: string;
  preview?: boolean;
}

export interface ScenarioPaneSeed {
  id: string;
  tabs: ScenarioTabSeed[];
  activeId: string | null;
  weight: number;
}

export interface ScenarioLayoutSeed {
  panes: ScenarioPaneSeed[];
  focusedPaneId: string;
}

export interface ScenarioProjectState {
  id: string;
  path: string;
  project: ProjectData;
  noteContents: Record<string, string>;
  typstContents: Record<string, string>;
  typstAssets: Record<string, Uint8Array>;
  typstFolders: string[];
  updatedAtByAsset: Record<string, string>;
  pdfs: Record<string, Uint8Array>;
  semanticIndices: Record<string, SemanticPdfIndex>;
  updatedAtByNote: Record<string, string>;
  updatedAtByTypst: Record<string, string>;
}

export interface ScenarioSeed {
  name: HarnessScenarioName;
  activeProjectId: string | null;
  projects: Record<string, ScenarioProjectState>;
  recentProjects: ProjectRegistryEntry[];
  setupState: SetupState;
  initialLayout?: ScenarioLayoutSeed;
}

const VANCE_SHA = 'a'.repeat(64);
const KNUTH_SHA = 'b'.repeat(64);

const NOW = '2026-11-22T18:30:00.000Z';
const EARLIER = '2026-11-20T14:10:00.000Z';
const OLDER = '2026-11-15T09:45:00.000Z';

function buildRichProject(): ScenarioProjectState {
  const collections: Collection[] = [
    {
      id: 'col-methods',
      name: 'Core Methods',
      parentId: null,
      createdAt: OLDER,
    },
    {
      id: 'col-typst',
      name: 'Typst & Typesetting',
      parentId: 'col-methods',
      createdAt: OLDER,
    },
    {
      id: 'col-reading',
      name: 'Background Reading',
      parentId: null,
      createdAt: EARLIER,
    },
  ];

  const noteCollections: Collection[] = [
    {
      id: 'ncol-drafts',
      name: 'Draft Outlines',
      parentId: null,
      createdAt: EARLIER,
    },
  ];

  const highlightsVance: SourceHighlight[] = [
    {
      id: 'hl-vance-1',
      sourceId: 'src-vance-2025',
      attachmentSha256: VANCE_SHA,
      anchor: {
        kind: 'pdf',
        page: 1,
        rects: [
          { x: 0.104, y: 0.21, width: 0.78, height: 0.022 },
          { x: 0.104, y: 0.232, width: 0.72, height: 0.022 },
        ],
      },
      text: 'linking PDF highlights directly to editable Markdown notes and Typst manuscripts eliminates transcription drift while preserving sub-50ms local interaction latency.',
      annotation: 'Strong motivation sentence for our introduction section.',
      section: 'Abstract',
      color: 'amber',
      createdAt: EARLIER,
      updatedAt: EARLIER,
    },
    {
      id: 'hl-vance-2',
      sourceId: 'src-vance-2025',
      attachmentSha256: VANCE_SHA,
      anchor: {
        kind: 'pdf',
        page: 1,
        rects: [
          { x: 0.104, y: 0.455, width: 0.76, height: 0.022 },
          { x: 0.104, y: 0.476, width: 0.74, height: 0.022 },
        ],
      },
      text: 'Each highlight carries normalized page coordinates, color semantics, and an anchored Markdown block so annotations stay synchronized with source passages.',
      annotation:
        'Compare this marker design with our highlight reconciliation notes.',
      section: '2. Bidirectional Highlight Synchronization',
      color: 'ziegel',
      createdAt: EARLIER,
      updatedAt: NOW,
    },
    {
      id: 'hl-vance-3',
      sourceId: 'src-vance-2025',
      attachmentSha256: VANCE_SHA,
      anchor: {
        kind: 'pdf',
        page: 2,
        rects: [
          { x: 0.104, y: 0.108, width: 0.78, height: 0.022 },
          { x: 0.104, y: 0.129, width: 0.66, height: 0.022 },
        ],
      },
      text: 'Across 42 graduate writers, integrated citation insertion cut context-switching overhead by 61 percent compared with external bibliography managers.',
      section: '3. Evaluation and Latency Measurements',
      color: 'sage',
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];

  const highlightsKnuth: SourceHighlight[] = [
    {
      id: 'hl-knuth-1',
      sourceId: 'src-knuth-1984',
      attachmentSha256: KNUTH_SHA,
      anchor: {
        kind: 'pdf',
        page: 1,
        rects: [
          { x: 0.104, y: 0.17, width: 0.76, height: 0.022 },
          { x: 0.104, y: 0.19, width: 0.78, height: 0.022 },
        ],
      },
      text: 'Instead of imagining that our main task is to instruct a computer what to do, let us concentrate rather on explaining to human beings what we want a computer to do.',
      annotation: 'Classic framing — cite alongside @vance2025.',
      section: 'Opening',
      color: 'slate',
      createdAt: OLDER,
      updatedAt: OLDER,
    },
  ];

  const sources: SourceItem[] = [
    {
      id: 'src-vance-2025',
      citekey: 'vance2025',
      type: 'article',
      title: 'Literate Academic Workflows in Unified Local-First Workspaces',
      authors: [
        { kind: 'person', first: 'Elena', last: 'Vance' },
        { kind: 'person', first: 'Marcus', last: 'Chen' },
        { kind: 'person', first: 'Priya', last: 'Subramanian' },
      ],
      year: '2025',
      venue: 'Proceedings of the Symposium on Scholarly Systems',
      volume: '14',
      issue: '2',
      pages: '41-58',
      doi: '10.1145/3613904.3642101',
      url: 'https://example.org/papers/vance-2025',
      abstract:
        'Modern scholarship fragments reading, annotation, citation management, and typesetting across disconnected applications. We evaluate unified local-first workspaces.',
      tags: ['workflows', 'local-first', 'typst'],
      collectionIds: ['col-methods', 'col-typst'],
      attachment: {
        kind: 'pdf',
        path: 'sources/vance2025.pdf',
        sha256: VANCE_SHA,
      },
      notePath: 'notes/vance2025.md',
      highlights: highlightsVance,
      createdAt: EARLIER,
      updatedAt: NOW,
    },
    {
      id: 'src-knuth-1984',
      citekey: 'knuth1984',
      type: 'article',
      title: 'Literate Programming',
      authors: [{ kind: 'person', first: 'Donald E.', last: 'Knuth' }],
      year: '1984',
      venue: 'The Computer Journal',
      volume: '27',
      issue: '2',
      pages: '97-111',
      doi: '10.1093/comjnl/27.2.97',
      abstract:
        'The author and his associates have been experimenting for the past several years with a programming language and documentation system called WEB.',
      tags: ['classic', 'literate-programming'],
      collectionIds: ['col-reading'],
      attachment: {
        kind: 'pdf',
        path: 'sources/knuth1984.pdf',
        sha256: KNUTH_SHA,
      },
      notePath: 'notes/knuth1984.md',
      highlights: highlightsKnuth,
      createdAt: OLDER,
      updatedAt: EARLIER,
    },
    {
      id: 'src-hauge-2024',
      citekey: 'hauge2024',
      type: 'inproceedings',
      title:
        'Incremental Layout and Live Semantic Preview Architectures for High-Density Multilingual Scientific Typesetting Systems',
      authors: [
        { kind: 'person', first: 'Lukas M.', last: 'Hauge' },
        { kind: 'person', first: 'Sora', last: 'Takahashi' },
        { kind: 'person', first: 'Amina', last: 'El-Mansouri' },
        { kind: 'person', first: 'Johannes', last: 'Lindqvist-Bergstrom' },
      ],
      year: '2024',
      venue: 'International Conference on Document Engineering (DocEng)',
      pages: '112-126',
      arxivId: '2409.10482',
      abstract:
        'We analyze incremental compilation pipelines that maintain responsive live previews during continuous editing of complex multilingual documents.',
      tags: ['typesetting', 'incremental', 'long-title-wrapping-check'],
      collectionIds: ['col-typst'],
      highlights: [],
      createdAt: EARLIER,
      updatedAt: EARLIER,
    },
    {
      id: 'src-field-notes',
      citekey: 'rivera2026',
      type: 'book',
      title: 'Reading with Field Notes',
      authors: [{ kind: 'person', first: 'Alex', last: 'Rivera' }],
      year: '2026',
      attachment: {
        kind: 'epub',
        path: 'sources/rivera2026.epub',
        sha256: 'c'.repeat(64),
      },
      tags: [],
      collectionIds: ['col-reading'],
      highlights: [],
      createdAt: NOW,
      updatedAt: NOW,
    },
    {
      id: 'src-web-margins',
      citekey: 'webmargins2026',
      type: 'webpage',
      title: 'Writing in the Margins',
      url: 'https://example.org/writing-in-the-margins',
      authors: [],
      attachment: {
        kind: 'snapshot',
        path: 'sources/webmargins2026.html',
        sha256: 'd'.repeat(64),
      },
      tags: [],
      collectionIds: ['col-reading'],
      highlights: [],
      createdAt: NOW,
      updatedAt: NOW,
    },
  ];

  let vanceNote = createSourceNoteTemplate(sources[0]);
  for (const hl of highlightsVance) {
    vanceNote = upsertHighlightInMarkdown(vanceNote, sources[0], hl);
  }
  vanceNote +=
    '\n## Synthesis\n\nKey takeaway: keeping citations, linked notes, and Typst source under one local project folder avoids synchronization friction. Cross-check with @knuth1984 and @hauge2024.\n';

  let knuthNote = createSourceNoteTemplate(sources[1]);
  for (const hl of highlightsKnuth) {
    knuthNote = upsertHighlightInMarkdown(knuthNote, sources[1], hl);
  }

  const draftOutlineNote = `# Literature Review Outline and Long-Form Wrapping Stress Test

This standalone note is filed under **Draft Outlines** and deliberately includes longer paragraphs, inline formatting, lists, and a fenced code block so layout wrapping and narrow viewports are easy to inspect.

## Research Questions

1. How does keeping highlights synchronized with Markdown notes affect synthesis speed compared with manual copy-paste workflows?
2. What visual hierarchy keeps a multi-pane academic workspace calm and scannable even at 900px viewport widths?

## Working Notes

- Cite @vance2025 for the 61% reduction in context-switching overhead across 42 graduate writers.
- Contrast with @knuth1984 on writing prose for human comprehension alongside formal artifacts.
- Mention @hauge2024 regarding incremental layout performance during continuous Typst editing.

\`\`\`typst
#set page(paper: "a4", margin: 2.2cm)
#show heading: set text(weight: "semibold")
\`\`\`
`;

  const scratchpadNote = `# Unfiled Reading Scratchpad

Quick questions to verify before submitting the camera-ready draft:

- Verify bibliography formatting in \`typst/main.typ\`.
- Check dark-mode page dimming contrast on PDF figures and Typst preview pages.
- Confirm long filenames and wrapped diagnostic messages stay readable in split panes.
`;

  const mainTypst = `#set document(title: "Unified Academic Workspaces", author: "Ziegel Field Study")
#set page(paper: "a4", margin: 2.5cm, numbering: "1")
#set text(font: "New Computer Modern", size: 11pt)

#import "chapter.typ": methodology-summary

= Unified Local-First Academic Workspaces

Local computers are fast enough that navigating citations, reading annotated PDFs, and compiling structured manuscripts should feel instantaneous @vance2025.

== Background

Building on Knuth's framing of literate documentation @knuth1984 and recent advances in incremental layout pipelines @hauge2024, we examine how tightly coupled editing panes reduce friction.

#methodology-summary()

== Mathematical Model

Let $L_"total" = L_"read" + L_"cite" + L_"compile"$ denote the round-trip latency of a single revision cycle. When each stage stays below $50 "ms"$, writers preserve flow.

#bibliography("references.bib", style: "ieee")
`;

  const chapterTypst = `// Reusable chapter section imported by typst/main.typ

#let methodology-summary() = [
  == Methodology

  We evaluated 42 graduate researchers across literature synthesis, citation management, and live manuscript editing tasks @vance2025. Each participant completed a structured writing benchmark with both separated tools and a unified local workspace.

  - *Highlight linking*: every passage retained page coordinates and color tags.
  - *Incremental preview*: sub-second preview updates preserved visual feedback during long paragraphs and wrapped equations.
]
`;

  const semanticVance: SemanticPdfIndex = {
    version: 2,
    sha256: VANCE_SHA,
    extractedAt: NOW,
    engine: 'nosco',
    noscoVersion: '0.4.0-harness',
    extractionStatus: 'complete',
    physicalPageCount: 2,
    failedPages: [],
    pageLabels: null,
    document: {
      schema_version: 2,
      physical_page_count: 2,
      sampled_pages: 2,
      failed_pages: [],
      extraction_status: 'complete',
      page_labels: null,
      xmp_diagnostics: [],
      header: {
        schema_version: 2,
        title: sources[0].title,
        abstract_text: sources[0].abstract,
        doi: sources[0].doi,
        journal: sources[0].venue,
        publication_date: { year: 2025 },
      },
      body: [
        {
          number: '1',
          title: 'Introduction',
          elements: [
            {
              Paragraph: {
                text: 'Local computers are fast enough that navigating citations, opening linked notes, and recompiling structured manuscripts should feel instantaneous. Prior studies on structured typesetting [1] and associative trails [3, 4] show that tight feedback loops improve revision quality.',
                bboxes: [{ page: 1, x: 64, y: 245, width: 470, height: 64 }],
                callouts: [
                  {
                    kind: 'Bibr',
                    text: '[1]',
                    start: 187,
                    end: 190,
                    target_ids: ['b0'],
                    target_groups: [['b0']],
                    target_match: 'single',
                  },
                  {
                    kind: 'Bibr',
                    text: '[3, 4]',
                    start: 214,
                    end: 220,
                    target_ids: ['b2', 'b3'],
                    target_groups: [['b2'], ['b3']],
                    target_match: 'multiple',
                  },
                ],
              },
            },
          ],
        },
        {
          number: '2',
          title: 'Bidirectional Highlight Synchronization',
          elements: [
            {
              Paragraph: {
                text: 'Each highlight carries normalized page coordinates, color semantics, and an anchored Markdown block so annotations stay synchronized with source passages, extending hypertext linking [5] to modern programmable typesetting [2, 6].',
                bboxes: [{ page: 1, x: 64, y: 356, width: 470, height: 42 }],
                callouts: [
                  {
                    kind: 'Bibr',
                    text: '[5]',
                    start: 183,
                    end: 186,
                    target_ids: ['b4'],
                    target_groups: [['b4']],
                    target_match: 'single',
                  },
                  {
                    kind: 'Bibr',
                    text: '[2, 6]',
                    start: 222,
                    end: 228,
                    target_ids: ['b1', 'b5'],
                    target_groups: [['b1'], ['b5']],
                    target_match: 'multiple',
                  },
                ],
              },
            },
          ],
        },
        {
          number: '3',
          title: 'Evaluation and Latency Measurements',
          elements: [
            {
              Paragraph: {
                text: 'Across 42 graduate writers, integrated citation insertion cut context-switching overhead by 61 percent compared with external bibliography managers.',
                bboxes: [{ page: 2, x: 64, y: 80, width: 470, height: 40 }],
              },
            },
          ],
        },
      ],
      tables: [
        {
          id: 'tab-1',
          label: 'Table 1',
          caption:
            'Median task completion latency across workspace configurations.',
          bboxes: [{ page: 2, x: 64, y: 145, width: 420, height: 68 }],
          rows: [
            {
              cells: [
                { text: 'Action', cols: 1, rows: 1, is_header: true },
                { text: 'Separate Tools', cols: 1, rows: 1, is_header: true },
                {
                  text: 'Unified Workspace',
                  cols: 1,
                  rows: 1,
                  is_header: true,
                },
              ],
            },
            {
              cells: [
                { text: 'Highlight to note quote', cols: 1, rows: 1 },
                { text: '14.2 s', cols: 1, rows: 1 },
                { text: '0.4 s', cols: 1, rows: 1 },
              ],
            },
            {
              cells: [
                { text: 'Insert verified citation', cols: 1, rows: 1 },
                { text: '11.8 s', cols: 1, rows: 1 },
                { text: '0.9 s', cols: 1, rows: 1 },
              ],
            },
          ],
        },
      ],
      references: [
        {
          schema_version: 2,
          id: 'b0',
          label: '[1]',
          title: 'Literate Programming',
          authors: [{ first_name: 'Donald E.', last_name: 'Knuth' }],
          journal: 'The Computer Journal',
          volume: '27',
          issue: '2',
          page_range: '97-111',
          date: { year: 1984 },
          doi: '10.1093/comjnl/27.2.97',
          raw_citation:
            'D. E. Knuth, Literate Programming, The Computer Journal, 27(2):97-111, 1984.',
          bboxes: [{ page: 2, x: 64, y: 262, width: 460, height: 16 }],
        },
        {
          schema_version: 2,
          id: 'b1',
          label: '[2]',
          title:
            'Incremental Layout and Live Semantic Preview Architectures for High-Density Multilingual Scientific Typesetting Systems',
          authors: [{ first_name: 'Lukas M.', last_name: 'Hauge' }],
          date: { year: 2024 },
          arxiv_id: '2409.10482',
          raw_citation:
            'L. M. Hauge, Incremental Typesetting for Scientific Documents, 2024.',
          bboxes: [{ page: 2, x: 64, y: 280, width: 440, height: 16 }],
        },
        {
          schema_version: 2,
          id: 'b2',
          label: '[3]',
          title: 'As We May Think',
          authors: [{ first_name: 'Vannevar', last_name: 'Bush' }],
          journal: 'The Atlantic Monthly',
          volume: '176',
          issue: '1',
          page_range: '101-108',
          date: { year: 1945 },
          doi: '10.1145/227181.227186',
          raw_citation:
            'V. Bush, As We May Think, The Atlantic Monthly, 176(1):101-108, 1945.',
          bboxes: [{ page: 2, x: 64, y: 298, width: 420, height: 16 }],
        },
        {
          schema_version: 2,
          id: 'b3',
          label: '[4]',
          title: 'Augmenting Human Intellect: A Conceptual Framework',
          authors: [{ first_name: 'Douglas C.', last_name: 'Engelbart' }],
          institution: 'Stanford Research Institute',
          date: { year: 1962 },
          doi: '10.21236/ad0289565',
          raw_citation:
            'D. C. Engelbart, Augmenting Human Intellect: A Conceptual Framework, SRI Report, 1962.',
          bboxes: [{ page: 2, x: 64, y: 316, width: 450, height: 16 }],
        },
        {
          schema_version: 2,
          id: 'b4',
          label: '[5]',
          title:
            'Complex Information Processing: A File Structure for the Complex, the Changing and the Indeterminate',
          authors: [{ first_name: 'Theodor H.', last_name: 'Nelson' }],
          book_title: 'Proceedings of the 20th ACM National Conference',
          page_range: '84-100',
          date: { year: 1965 },
          doi: '10.1145/800197.806036',
          raw_citation:
            'T. H. Nelson, Complex Information Processing, ACM National Conference, 1965.',
          bboxes: [{ page: 2, x: 64, y: 334, width: 450, height: 16 }],
        },
        {
          schema_version: 2,
          id: 'b5',
          label: '[6]',
          title: 'Typst: Programmable Markup-Based Typesetting',
          authors: [{ first_name: 'Laurenz', last_name: 'Mädje' }],
          date: { year: 2022 },
          url: 'https://typst.app/docs/',
          raw_citation:
            'L. Mädje, Typst: Programmable Markup-Based Typesetting, Technical University of Berlin, 2022.',
          bboxes: [{ page: 2, x: 64, y: 352, width: 430, height: 16 }],
        },
      ],
    },
  };

  const semanticKnuth: SemanticPdfIndex = {
    version: 2,
    sha256: KNUTH_SHA,
    extractedAt: OLDER,
    engine: 'nosco',
    noscoVersion: '0.4.0-harness',
    extractionStatus: 'complete',
    physicalPageCount: 1,
    failedPages: [],
    pageLabels: null,
    document: {
      schema_version: 2,
      physical_page_count: 1,
      sampled_pages: 1,
      failed_pages: [],
      extraction_status: 'complete',
      page_labels: null,
      xmp_diagnostics: [],
      header: {
        schema_version: 2,
        title: sources[1].title,
        abstract_text: sources[1].abstract,
        doi: sources[1].doi,
        journal: sources[1].venue,
        publication_date: { year: 1984 },
      },
      body: [
        {
          number: '1',
          title: 'Opening',
          elements: [
            {
              Paragraph: {
                text: 'Early visions of personal scholarly trails [1] and interactive intellect augmentation [2] motivate weaving prose and formal code into one readable artifact [3].',
                bboxes: [{ page: 1, x: 64, y: 120, width: 460, height: 40 }],
                callouts: [
                  {
                    kind: 'Bibr',
                    text: '[1]',
                    start: 43,
                    end: 46,
                    target_ids: ['k0'],
                    target_groups: [['k0']],
                    target_match: 'single',
                  },
                  {
                    kind: 'Bibr',
                    text: '[2]',
                    start: 86,
                    end: 89,
                    target_ids: ['k1'],
                    target_groups: [['k1']],
                    target_match: 'single',
                  },
                  {
                    kind: 'Bibr',
                    text: '[3]',
                    start: 156,
                    end: 159,
                    target_ids: ['k2'],
                    target_groups: [['k2']],
                    target_match: 'single',
                  },
                ],
              },
            },
          ],
        },
      ],
      references: [
        {
          schema_version: 2,
          id: 'k0',
          label: '[1]',
          title: 'As We May Think',
          authors: [{ first_name: 'Vannevar', last_name: 'Bush' }],
          journal: 'The Atlantic Monthly',
          date: { year: 1945 },
          doi: '10.1145/227181.227186',
          raw_citation: 'V. Bush, As We May Think, The Atlantic Monthly, 1945.',
        },
        {
          schema_version: 2,
          id: 'k1',
          label: '[2]',
          title: 'Augmenting Human Intellect: A Conceptual Framework',
          authors: [{ first_name: 'Douglas C.', last_name: 'Engelbart' }],
          institution: 'Stanford Research Institute',
          date: { year: 1962 },
          doi: '10.21236/ad0289565',
          raw_citation: 'D. C. Engelbart, Augmenting Human Intellect, 1962.',
        },
        {
          schema_version: 2,
          id: 'k2',
          label: '[3]',
          title:
            'Complex Information Processing: A File Structure for the Complex, the Changing and the Indeterminate',
          authors: [{ first_name: 'Theodor H.', last_name: 'Nelson' }],
          book_title: 'Proceedings of the 20th ACM National Conference',
          date: { year: 1965 },
          doi: '10.1145/800197.806036',
          raw_citation: 'T. H. Nelson, Complex Information Processing, 1965.',
        },
        {
          schema_version: 2,
          id: 'k3',
          label: '[4]',
          title: 'The TeXbook',
          authors: [{ first_name: 'Donald E.', last_name: 'Knuth' }],
          publisher: 'Addison-Wesley',
          date: { year: 1984 },
          isbn: '9780201134483',
          raw_citation: 'D. E. Knuth, The TeXbook, Addison-Wesley, 1984.',
        },
      ],
    },
  };

  return {
    id: 'proj-ziegel-study',
    path: '/harness/projects/ziegel-field-study',
    project: {
      meta: {
        id: 'proj-ziegel-study',
        name: 'Ziegel Field Study',
        createdAt: OLDER,
        updatedAt: NOW,
        version: 1,
      },
      collections,
      noteCollections,
      noteCollectionIds: {
        'notes/draft-outline.md': ['ncol-drafts'],
      },
      sources,
    },
    noteContents: {
      'notes/vance2025.md': vanceNote,
      'notes/knuth1984.md': knuthNote,
      'notes/draft-outline.md': draftOutlineNote,
      'notes/scratchpad.md': scratchpadNote,
    },
    typstContents: {
      'typst/main.typ': mainTypst,
      'typst/chapter.typ': chapterTypst,
      'typst/empty.typ': '',
      'typst/chapters/intro.typ': '= Introduction',
    },
    typstAssets: {
      'typst/figures/diagram.svg': new TextEncoder().encode(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><rect x="10" y="10" width="100" height="60" rx="8" fill="#ad543a"/></svg>',
      ),
      'typst/styles/custom.csl': new TextEncoder().encode(
        '<style xmlns="http://purl.org/net/xbiblio/csl" version="1.0"><info><title>Ziegel Author</title><id>https://example.org/ziegel-author</id></info><citation><layout><text variable="title"/></layout></citation></style>',
      ),
    },
    updatedAtByAsset: {},
    typstFolders: [
      'typst/appendix',
      'typst/chapters',
      'typst/figures',
      'typst/styles',
    ],
    pdfs: {
      'src-vance-2025': SAMPLE_PDF_PRIMARY,
      'src-knuth-1984': SAMPLE_PDF_SECONDARY,
    },
    semanticIndices: {
      'src-vance-2025': semanticVance,
      'src-knuth-1984': semanticKnuth,
    },
    updatedAtByNote: {
      'notes/vance2025.md': NOW,
      'notes/knuth1984.md': EARLIER,
      'notes/draft-outline.md': NOW,
      'notes/scratchpad.md': EARLIER,
    },
    updatedAtByTypst: {
      'typst/main.typ': NOW,
      'typst/chapter.typ': EARLIER,
      'typst/empty.typ': OLDER,
    },
  };
}

function buildEmptyProject(): ScenarioProjectState {
  return {
    id: 'proj-empty-workspace',
    path: '/harness/projects/empty-workspace',
    project: {
      meta: {
        id: 'proj-empty-workspace',
        name: 'Empty Workspace',
        createdAt: NOW,
        updatedAt: NOW,
        version: 1,
      },
      collections: [],
      noteCollections: [],
      noteCollectionIds: {},
      sources: [],
    },
    noteContents: {},
    typstContents: {},
    typstAssets: {},
    typstFolders: [],
    updatedAtByAsset: {},
    pdfs: {},
    semanticIndices: {},
    updatedAtByNote: {},
    updatedAtByTypst: {},
  };
}

export function buildNoteSummaries(state: ScenarioProjectState): NoteSummary[] {
  const sourceByNotePath = new Map(
    state.project.sources
      .filter((source) => Boolean(source.notePath))
      .map((source) => [source.notePath as string, source]),
  );
  const validNoteCollectionIds = new Set(
    state.project.noteCollections.map(({ id }) => id),
  );

  return Object.entries(state.noteContents)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, content]) => {
      const name = path.split('/').at(-1) ?? path;
      const heading = /^#\s+(.+)$/m.exec(content)?.[1]?.trim();
      const linkedSource = sourceByNotePath.get(path);
      return {
        path,
        name,
        title: heading || linkedSource?.title || name.replace(/\.md$/i, ''),
        sourceId: linkedSource?.id,
        collectionIds: linkedSource
          ? []
          : (state.project.noteCollectionIds[path] ?? []).filter((id) =>
              validNoteCollectionIds.has(id),
            ),
        updatedAt: state.updatedAtByNote[path] ?? NOW,
        ...noteLinkSummary(content),
      };
    });
}

export function buildTypstSummaries(
  state: ScenarioProjectState,
): TypstFileSummary[] {
  return Object.keys(state.typstContents)
    .sort((a, b) => a.localeCompare(b))
    .map((path) => ({
      path,
      name: path.split('/').at(-1) ?? path,
      updatedAt: state.updatedAtByTypst[path] ?? NOW,
      ...analyzeTypstFile(path, state.typstContents[path]),
    }));
}

export function typstExtension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
}

export function buildProjectSnapshot(
  state: ScenarioProjectState,
): ProjectSnapshot {
  return {
    project: structuredClone(state.project),
    path: state.path,
    notes: buildNoteSummaries(state),
    typstFiles: buildTypstSummaries(state),
    typstAssets: Object.keys(state.typstAssets)
      .sort((a, b) => a.localeCompare(b))
      .map((path) => {
        const name = path.split('/').at(-1) ?? path;
        return {
          path,
          name,
          extension: typstExtension(name).toLowerCase(),
          sizeBytes: state.typstAssets[path].byteLength,
          updatedAt: state.updatedAtByAsset[path] ?? NOW,
        };
      }),
    typstFolders: [...state.typstFolders]
      .sort((a, b) => a.localeCompare(b))
      .map((path) => ({ path, name: path.split('/').at(-1) ?? path })),
  };
}

export function isHarnessScenarioName(
  value: string | null | undefined,
): value is HarnessScenarioName {
  return (
    value === 'default' ||
    value === 'empty' ||
    value === 'typst' ||
    value === 'notes' ||
    value === 'pdf' ||
    value === 'welcome' ||
    value === 'setup'
  );
}

export function createScenarioSeed(
  name: HarnessScenarioName = 'default',
): ScenarioSeed {
  const rich = buildRichProject();
  const empty = buildEmptyProject();
  const projects: Record<string, ScenarioProjectState> = {
    [rich.id]: rich,
    [empty.id]: empty,
  };
  const recentProjects: ProjectRegistryEntry[] = [
    {
      id: rich.id,
      name: rich.project.meta.name,
      path: rich.path,
      lastOpenedAt: NOW,
      managed: true,
    },
    {
      id: empty.id,
      name: empty.project.meta.name,
      path: empty.path,
      lastOpenedAt: EARLIER,
      managed: true,
    },
  ];

  const completedSetup: SetupState = {
    completed: true,
    nosco: {
      available: true,
      binaryFound: true,
      modelsFound: true,
      version: '0.4.0-harness',
      binaryPath: '/harness/bin/nosco',
      modelsPath: '/harness/models/nosco',
      modelMode: 'full',
      source: 'managed',
      canInspect: true,
    },
  };

  switch (name) {
    case 'empty':
      return {
        name,
        activeProjectId: empty.id,
        projects,
        recentProjects,
        setupState: completedSetup,
        initialLayout: {
          panes: [
            {
              id: 'pane-1',
              tabs: [{ kind: 'library' }],
              activeId: 'library',
              weight: 1,
            },
          ],
          focusedPaneId: 'pane-1',
        },
      };

    case 'typst':
      return {
        name,
        activeProjectId: rich.id,
        projects,
        recentProjects,
        setupState: completedSetup,
        initialLayout: {
          panes: [
            {
              id: 'pane-1',
              tabs: [
                { kind: 'typst', filePath: 'typst/main.typ' },
                { kind: 'typst', filePath: 'typst/chapter.typ' },
                { kind: 'typst', filePath: 'typst/empty.typ' },
              ],
              activeId: 'typst:typst/main.typ',
              weight: 0.52,
            },
            {
              id: 'pane-2',
              tabs: [{ kind: 'typst-preview', filePath: 'typst/main.typ' }],
              activeId: 'typst-preview:typst/main.typ',
              weight: 0.48,
            },
          ],
          focusedPaneId: 'pane-1',
        },
      };

    case 'notes':
      return {
        name,
        activeProjectId: rich.id,
        projects,
        recentProjects,
        setupState: completedSetup,
        initialLayout: {
          panes: [
            {
              id: 'pane-1',
              tabs: [
                { kind: 'note', notePath: 'notes/vance2025.md' },
                { kind: 'note', notePath: 'notes/draft-outline.md' },
              ],
              activeId: 'note:notes/vance2025.md',
              weight: 1,
            },
          ],
          focusedPaneId: 'pane-1',
        },
      };

    case 'pdf':
      return {
        name,
        activeProjectId: rich.id,
        projects,
        recentProjects,
        setupState: completedSetup,
        initialLayout: {
          panes: [
            {
              id: 'pane-1',
              tabs: [{ kind: 'reader', sourceId: 'src-vance-2025' }],
              activeId: 'reader:src-vance-2025',
              weight: 0.56,
            },
            {
              id: 'pane-2',
              tabs: [{ kind: 'note', notePath: 'notes/vance2025.md' }],
              activeId: 'note:notes/vance2025.md',
              weight: 0.44,
            },
          ],
          focusedPaneId: 'pane-1',
        },
      };

    case 'welcome':
      return {
        name,
        activeProjectId: null,
        projects,
        recentProjects,
        setupState: completedSetup,
      };

    case 'setup':
      return {
        name,
        activeProjectId: rich.id,
        projects,
        recentProjects,
        setupState: {
          completed: false,
          nosco: {
            available: false,
            binaryFound: false,
            modelsFound: false,
            modelMode: 'none',
            source: 'managed',
          },
        },
      };

    default:
      return {
        name: 'default',
        activeProjectId: rich.id,
        projects,
        recentProjects,
        setupState: completedSetup,
        initialLayout: {
          panes: [
            {
              id: 'pane-1',
              tabs: [
                { kind: 'library' },
                { kind: 'note', notePath: 'notes/vance2025.md' },
                { kind: 'typst', filePath: 'typst/main.typ' },
              ],
              activeId: 'library',
              weight: 1,
            },
          ],
          focusedPaneId: 'pane-1',
        },
      };
  }
}
