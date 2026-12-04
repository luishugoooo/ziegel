// Validation keywords from the Nosco v2 Draft 2020-12 schema catalogue.
// Source: nosco schema
export interface Schema {
  $ref?: string;
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  minimum?: number;
  maximum?: number;
  items?: Schema;
}

export const noscoSchema: Record<string, Schema> = {
  Address: {
    properties: {
      addr_line: {
        type: ['string', 'null'],
      },
      country: {
        type: ['string', 'null'],
      },
      country_code: {
        type: ['string', 'null'],
      },
      post_box: {
        type: ['string', 'null'],
      },
      post_code: {
        type: ['string', 'null'],
      },
      region: {
        type: ['string', 'null'],
      },
      settlement: {
        type: ['string', 'null'],
      },
    },
    type: 'object',
  },
  Affiliation: {
    properties: {
      address: {
        anyOf: [
          {
            $ref: '#/$defs/Address',
          },
          {
            type: 'null',
          },
        ],
      },
      departments: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      institutions: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      key: {
        type: ['string', 'null'],
      },
      laboratories: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      marker: {
        type: ['string', 'null'],
      },
      raw_affiliation: {
        type: ['string', 'null'],
      },
    },
    type: 'object',
  },
  BBox: {
    properties: {
      height: {
        type: 'number',
      },
      page: {
        minimum: 0,
        type: 'integer',
      },
      width: {
        type: 'number',
      },
      x: {
        type: 'number',
      },
      y: {
        type: 'number',
      },
    },
    required: ['page', 'x', 'y', 'width', 'height'],
    type: 'object',
  },
  BodyElement: {
    oneOf: [
      {
        additionalProperties: false,
        properties: {
          Paragraph: {
            $ref: '#/$defs/Paragraph',
          },
        },
        required: ['Paragraph'],
        type: 'object',
      },
      {
        additionalProperties: false,
        properties: {
          Formula: {
            $ref: '#/$defs/Formula',
          },
        },
        required: ['Formula'],
        type: 'object',
      },
      {
        additionalProperties: false,
        properties: {
          List: {
            items: {
              $ref: '#/$defs/ListItem',
            },
            type: 'array',
          },
        },
        required: ['List'],
        type: 'object',
      },
      {
        additionalProperties: false,
        properties: {
          Note: {
            type: 'string',
          },
        },
        required: ['Note'],
        type: 'object',
      },
    ],
  },
  BoundingBox: {
    properties: {
      height: {
        type: 'number',
      },
      page: {
        minimum: 0,
        type: 'integer',
      },
      width: {
        type: 'number',
      },
      x: {
        type: 'number',
      },
      y: {
        type: 'number',
      },
    },
    required: ['page', 'x', 'y', 'width', 'height'],
    type: 'object',
  },
  Callout: {
    properties: {
      end: {
        minimum: 0,
        type: 'integer',
      },
      kind: {
        $ref: '#/$defs/CalloutKind',
      },
      start: {
        minimum: 0,
        type: 'integer',
      },
      target_groups: {
        items: {
          items: {
            type: 'string',
          },
          type: 'array',
        },
        type: 'array',
      },
      target_ids: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      target_match: {
        $ref: '#/$defs/CalloutMatch',
      },
      text: {
        type: 'string',
      },
    },
    required: [
      'kind',
      'start',
      'end',
      'target_ids',
      'target_match',
      'target_groups',
    ],
    type: 'object',
  },
  CalloutKind: {
    enum: ['Bibr', 'Figure', 'Table', 'Formula', 'Footnote'],
    type: 'string',
  },
  CalloutMatch: {
    enum: ['unmatched', 'single', 'multiple', 'ambiguous', 'partial'],
    type: 'string',
  },
  Capabilities: {
    properties: {
      models_home: {
        type: ['string', 'null'],
      },
      operations: {
        items: {
          $ref: '#/$defs/OperationCapability',
        },
        type: 'array',
      },
      pack_mode: {
        $ref: '#/$defs/PackMode',
      },
      schema_version: {
        $ref: '#/$defs/SchemaVersion',
      },
      version: {
        type: 'string',
      },
    },
    required: [
      'schema_version',
      'version',
      'models_home',
      'pack_mode',
      'operations',
    ],
    type: 'object',
  },
  Citation: {
    properties: {
      arxiv_id: {
        type: ['string', 'null'],
      },
      authors: {
        items: {
          $ref: '#/$defs/Person',
        },
        type: 'array',
      },
      bboxes: {
        items: {
          $ref: '#/$defs/BBox',
        },
        type: 'array',
      },
      book_title: {
        type: ['string', 'null'],
      },
      date: {
        anyOf: [
          {
            $ref: '#/$defs/Date',
          },
          {
            type: 'null',
          },
        ],
      },
      doi: {
        type: ['string', 'null'],
      },
      editors: {
        items: {
          $ref: '#/$defs/Person',
        },
        type: 'array',
      },
      first_page: {
        type: ['string', 'null'],
      },
      id: {
        type: ['string', 'null'],
      },
      institution: {
        type: ['string', 'null'],
      },
      isbn: {
        type: ['string', 'null'],
      },
      issn: {
        type: ['string', 'null'],
      },
      issue: {
        type: ['string', 'null'],
      },
      journal: {
        type: ['string', 'null'],
      },
      label: {
        type: ['string', 'null'],
      },
      last_page: {
        type: ['string', 'null'],
      },
      location: {
        type: ['string', 'null'],
      },
      note: {
        type: ['string', 'null'],
      },
      page_range: {
        type: ['string', 'null'],
      },
      pmcid: {
        type: ['string', 'null'],
      },
      pmid: {
        type: ['string', 'null'],
      },
      publisher: {
        type: ['string', 'null'],
      },
      raw_citation: {
        type: 'string',
      },
      schema_version: {
        $ref: '#/$defs/SchemaVersion',
      },
      series: {
        type: ['string', 'null'],
      },
      title: {
        type: ['string', 'null'],
      },
      url: {
        type: ['string', 'null'],
      },
      volume: {
        type: ['string', 'null'],
      },
    },
    required: ['schema_version'],
    type: 'object',
  },
  Date: {
    properties: {
      day: {
        maximum: 255,
        minimum: 0,
        type: ['integer', 'null'],
      },
      month: {
        maximum: 255,
        minimum: 0,
        type: ['integer', 'null'],
      },
      raw: {
        type: 'string',
      },
      year: {
        type: ['integer', 'null'],
      },
    },
    type: 'object',
  },
  Document: {
    properties: {
      acknowledgements: {
        type: ['string', 'null'],
      },
      annexes: {
        items: {
          $ref: '#/$defs/Section',
        },
        type: 'array',
      },
      body: {
        items: {
          $ref: '#/$defs/Section',
        },
        type: 'array',
      },
      extraction_status: {
        $ref: '#/$defs/ExtractionStatus',
      },
      failed_pages: {
        items: {
          $ref: '#/$defs/PageFailure',
        },
        type: 'array',
      },
      figures: {
        items: {
          $ref: '#/$defs/Figure',
        },
        type: 'array',
      },
      footnotes: {
        items: {
          $ref: '#/$defs/Footnote',
        },
        type: 'array',
      },
      header: {
        $ref: '#/$defs/Header',
      },
      page_labels: {
        items: {
          type: 'string',
        },
        type: ['array', 'null'],
      },
      physical_page_count: {
        minimum: 0,
        type: 'integer',
      },
      references: {
        items: {
          $ref: '#/$defs/Citation',
        },
        type: 'array',
      },
      sampled_pages: {
        minimum: 0,
        type: 'integer',
      },
      schema_version: {
        $ref: '#/$defs/SchemaVersion',
      },
      tables: {
        items: {
          $ref: '#/$defs/Table',
        },
        type: 'array',
      },
      xmp_diagnostics: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
    },
    required: [
      'schema_version',
      'header',
      'physical_page_count',
      'sampled_pages',
      'failed_pages',
      'extraction_status',
      'page_labels',
      'xmp_diagnostics',
    ],
    type: 'object',
  },
  ExtractionStatus: {
    enum: ['complete', 'partial', 'failed'],
    type: 'string',
  },
  Figure: {
    properties: {
      bboxes: {
        items: {
          $ref: '#/$defs/BBox',
        },
        type: 'array',
      },
      caption: {
        type: ['string', 'null'],
      },
      content: {
        type: ['string', 'null'],
      },
      header: {
        type: ['string', 'null'],
      },
      id: {
        type: ['string', 'null'],
      },
      label: {
        type: ['string', 'null'],
      },
    },
    type: 'object',
  },
  Footnote: {
    properties: {
      id: {
        type: ['string', 'null'],
      },
      label: {
        type: ['string', 'null'],
      },
      page: {
        minimum: 0,
        type: ['integer', 'null'],
      },
      text: {
        type: 'string',
      },
    },
    type: 'object',
  },
  Formula: {
    properties: {
      bboxes: {
        items: {
          $ref: '#/$defs/BBox',
        },
        type: 'array',
      },
      id: {
        type: ['string', 'null'],
      },
      label: {
        type: ['string', 'null'],
      },
      text: {
        type: 'string',
      },
    },
    type: 'object',
  },
  Header: {
    properties: {
      abstract_text: {
        type: ['string', 'null'],
      },
      affiliations: {
        items: {
          $ref: '#/$defs/Affiliation',
        },
        type: 'array',
      },
      arxiv_id: {
        type: ['string', 'null'],
      },
      authors: {
        items: {
          $ref: '#/$defs/Person',
        },
        type: 'array',
      },
      copyright: {
        type: ['string', 'null'],
      },
      dates: {
        items: {
          $ref: '#/$defs/Date',
        },
        type: 'array',
      },
      doi: {
        type: ['string', 'null'],
      },
      editors: {
        items: {
          $ref: '#/$defs/Person',
        },
        type: 'array',
      },
      eissn: {
        type: ['string', 'null'],
      },
      funding_note: {
        type: ['string', 'null'],
      },
      isbn: {
        type: ['string', 'null'],
      },
      issn: {
        type: ['string', 'null'],
      },
      issue: {
        type: ['string', 'null'],
      },
      journal: {
        type: ['string', 'null'],
      },
      keywords: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      language: {
        type: ['string', 'null'],
      },
      location: {
        type: ['string', 'null'],
      },
      meeting: {
        type: ['string', 'null'],
      },
      note: {
        type: ['string', 'null'],
      },
      pages: {
        type: ['string', 'null'],
      },
      pmcid: {
        type: ['string', 'null'],
      },
      pmid: {
        type: ['string', 'null'],
      },
      publication_date: {
        anyOf: [
          {
            $ref: '#/$defs/Date',
          },
          {
            type: 'null',
          },
        ],
      },
      publisher: {
        type: ['string', 'null'],
      },
      schema_version: {
        $ref: '#/$defs/SchemaVersion',
      },
      submission_note: {
        type: ['string', 'null'],
      },
      title: {
        type: ['string', 'null'],
      },
      urls: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      volume: {
        type: ['string', 'null'],
      },
    },
    required: ['schema_version'],
    type: 'object',
  },
  IdentifierCandidate: {
    properties: {
      kind: {
        $ref: '#/$defs/IdentifierKind',
      },
      origin: {
        $ref: '#/$defs/IdentifierOrigin',
      },
      page: {
        minimum: 0,
        type: ['integer', 'null'],
      },
      rank: {
        maximum: 65535,
        minimum: 0,
        type: 'integer',
      },
      value: {
        type: 'string',
      },
    },
    required: ['kind', 'value', 'origin', 'page', 'rank'],
    type: 'object',
  },
  IdentifierKind: {
    enum: ['doi', 'isbn', 'arxiv', 'pmid', 'pmcid'],
    type: 'string',
  },
  IdentifierOrigin: {
    enum: ['xmp', 'info', 'frontmatter', 'link', 'cover'],
    type: 'string',
  },
  InspectResult: {
    properties: {
      extraction_status: {
        $ref: '#/$defs/ExtractionStatus',
      },
      failed_pages: {
        items: {
          $ref: '#/$defs/PageFailure',
        },
        type: 'array',
      },
      header: {
        $ref: '#/$defs/Header',
      },
      identifier_candidates: {
        items: {
          $ref: '#/$defs/IdentifierCandidate',
        },
        type: 'array',
      },
      is_scanned: {
        type: 'boolean',
      },
      page_labels: {
        items: {
          type: 'string',
        },
        type: ['array', 'null'],
      },
      physical_page_count: {
        minimum: 0,
        type: 'integer',
      },
      sampled_pages: {
        minimum: 0,
        type: 'integer',
      },
      sampled_paragraphs: {
        items: {
          $ref: '#/$defs/SampledParagraph',
        },
        type: 'array',
      },
      sampled_text_chars: {
        minimum: 0,
        type: 'integer',
      },
      schema_version: {
        $ref: '#/$defs/SchemaVersion',
      },
      xmp_diagnostics: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
    },
    required: [
      'schema_version',
      'physical_page_count',
      'sampled_pages',
      'failed_pages',
      'extraction_status',
      'page_labels',
      'xmp_diagnostics',
      'is_scanned',
      'sampled_text_chars',
      'sampled_paragraphs',
      'header',
      'identifier_candidates',
    ],
    type: 'object',
  },
  ListItem: {
    properties: {
      label: {
        type: ['string', 'null'],
      },
      text: {
        type: 'string',
      },
    },
    type: 'object',
  },
  Operation: {
    enum: ['inspect', 'header', 'fulltext', 'references', 'parse-citation'],
    type: 'string',
  },
  OperationCapability: {
    properties: {
      available: {
        type: 'boolean',
      },
      missing_assets: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      missing_optional_assets: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      operation: {
        $ref: '#/$defs/Operation',
      },
      optional_assets: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      required_assets: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
    },
    required: [
      'operation',
      'available',
      'required_assets',
      'optional_assets',
      'missing_assets',
      'missing_optional_assets',
    ],
    type: 'object',
  },
  PackMode: {
    enum: ['compact', 'raw_grobid', 'missing'],
    type: 'string',
  },
  PageFailure: {
    properties: {
      message: {
        type: 'string',
      },
      page: {
        minimum: 0,
        type: 'integer',
      },
    },
    required: ['page', 'message'],
    type: 'object',
  },
  PageInfo: {
    properties: {
      block_range: {
        $ref: '#/$defs/Range_of_uint',
      },
      error: {
        type: ['string', 'null'],
      },
      extraction_status: {
        $ref: '#/$defs/ExtractionStatus',
      },
      height: {
        type: 'number',
      },
      line_range: {
        $ref: '#/$defs/Range_of_uint',
      },
      main_area: {
        $ref: '#/$defs/BoundingBox',
      },
      number: {
        minimum: 0,
        type: 'integer',
      },
      token_range: {
        $ref: '#/$defs/Range_of_uint',
      },
      width: {
        type: 'number',
      },
    },
    required: [
      'number',
      'extraction_status',
      'error',
      'width',
      'height',
      'main_area',
      'block_range',
      'line_range',
      'token_range',
    ],
    type: 'object',
  },
  Paragraph: {
    properties: {
      bboxes: {
        items: {
          $ref: '#/$defs/BBox',
        },
        type: 'array',
      },
      callouts: {
        items: {
          $ref: '#/$defs/Callout',
        },
        type: 'array',
      },
      text: {
        type: 'string',
      },
    },
    type: 'object',
  },
  Person: {
    properties: {
      affiliation_keys: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      affiliation_markers: {
        items: {
          type: 'string',
        },
        type: 'array',
      },
      corresp: {
        type: 'boolean',
      },
      email: {
        type: ['string', 'null'],
      },
      first_name: {
        type: ['string', 'null'],
      },
      last_name: {
        type: ['string', 'null'],
      },
      middle_name: {
        type: ['string', 'null'],
      },
      orcid: {
        type: ['string', 'null'],
      },
      organization: {
        type: ['string', 'null'],
      },
      raw_name: {
        type: ['string', 'null'],
      },
      suffix: {
        type: ['string', 'null'],
      },
      title: {
        type: ['string', 'null'],
      },
    },
    type: 'object',
  },
  Range_of_uint: {
    properties: {
      end: {
        minimum: 0,
        type: 'integer',
      },
      start: {
        minimum: 0,
        type: 'integer',
      },
    },
    required: ['start', 'end'],
    type: 'object',
  },
  SampledParagraph: {
    properties: {
      page: {
        minimum: 0,
        type: 'integer',
      },
      text: {
        type: 'string',
      },
    },
    required: ['page', 'text'],
    type: 'object',
  },
  SchemaVersion: {
    const: 2,
    type: 'integer',
  },
  Section: {
    properties: {
      elements: {
        items: {
          $ref: '#/$defs/BodyElement',
        },
        type: 'array',
      },
      number: {
        type: ['string', 'null'],
      },
      subsections: {
        items: {
          $ref: '#/$defs/Section',
        },
        type: 'array',
      },
      title: {
        type: ['string', 'null'],
      },
    },
    type: 'object',
  },
  Table: {
    properties: {
      bboxes: {
        items: {
          $ref: '#/$defs/BBox',
        },
        type: 'array',
      },
      caption: {
        type: ['string', 'null'],
      },
      content: {
        type: ['string', 'null'],
      },
      header: {
        type: ['string', 'null'],
      },
      id: {
        type: ['string', 'null'],
      },
      label: {
        type: ['string', 'null'],
      },
      note: {
        type: ['string', 'null'],
      },
      rows: {
        items: {
          $ref: '#/$defs/TableRow',
        },
        type: 'array',
      },
    },
    type: 'object',
  },
  TableCell: {
    properties: {
      cols: {
        minimum: 0,
        type: 'integer',
      },
      is_header: {
        type: 'boolean',
      },
      rows: {
        minimum: 0,
        type: 'integer',
      },
      text: {
        type: 'string',
      },
    },
    required: ['cols', 'rows'],
    type: 'object',
  },
  TableRow: {
    properties: {
      cells: {
        items: {
          $ref: '#/$defs/TableCell',
        },
        type: 'array',
      },
    },
    type: 'object',
  },
};
