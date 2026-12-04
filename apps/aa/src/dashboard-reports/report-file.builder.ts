// Pure builders: dashboard stats -> readable rows -> Excel/PDF/DOCX buffers.
// No NestJS or database dependencies here so the output logic stays testable.

import * as fs from 'fs';
import * as path from 'path';
import * as XLSX from 'xlsx-js-style';
import {
  AlignmentType,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import {
  ReportChartKind,
  ReportDefinition,
  ReportFormat,
  STAT_LABELS,
} from './report.config';
import {
  createReportFormatter,
  ReportLocale,
  ReportTranslations,
} from './report-labels';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const PDFDocument = require('pdfkit') as typeof import('pdfkit');

/** Mukta covers Latin + Devanagari; pdfkit's Helvetica renders Nepali as garbage. */
let resolvedFontPaths: { regular: string; bold: string } | null | undefined;
const resolveFontPaths = (): { regular: string; bold: string } | null => {
  if (resolvedFontPaths !== undefined) return resolvedFontPaths;
  const candidates = (file: string) => [
    path.join(__dirname, 'assets', 'fonts', file),
    path.join(__dirname, '..', 'assets', 'fonts', file),
    path.join(process.cwd(), 'dist', 'apps', 'aa', 'assets', 'fonts', file),
    path.join(process.cwd(), 'apps', 'aa', 'src', 'assets', 'fonts', file),
  ];
  const pick = (file: string): string | null =>
    candidates(file).find((candidate) => fs.existsSync(candidate)) ?? null;
  const regular = pick('Mukta-Regular.ttf');
  const bold = pick('Mukta-Bold.ttf');
  resolvedFontPaths = regular && bold ? { regular, bold } : null;
  return resolvedFontPaths;
};

export type ReportRow = {
  section: string;
  category: string;
  value: string | number;
};

export type ReportCell = string | number;

export type ReportChartSeries = {
  name: string;
  values: number[];
};

/**
 * A chart drawn above its table in the PDF only — `buildExcel` ignores it, so
 * the spreadsheet keeps exactly the rows and headers it has today. Everything
 * is drawn as donuts: `donut` for one list of slices, `donutGrid` for one ring
 * per row when a table carries two dimensions.
 */
export type ReportChart = {
  kind: ReportChartKind;
  title?: string;
  categories: string[];
  series: ReportChartSeries[];
};

export type ReportTable = {
  title?: string;
  columns: string[];
  rows: ReportCell[][];
  charts?: ReportChart[];
};

/** One selected dashboard report's contribution to a combined file. */
export type ReportSection = {
  title?: string;
  tables: ReportTable[];
};

/** Everything a file builder needs, for one report or many selected reports. */
export type ReportDocument = {
  title: string;
  projectName: string;
  sections: ReportSection[];
  /** Translations supplied by the UI, keyed by the English source text. */
  translations?: ReportTranslations;
};

export type BucketOptions = {
  hideZeroBuckets?: boolean;
  hiddenIds?: string[];
};

export type BuildReportRowsOptions = {
  /** Routed project id, used to scope ACTIVITIES_* and communication stats. */
  projectId?: string;
};

export interface ReportFile {
  filename: string;
  mimeType: string;
  base64: string;
}

export type DashboardStats = {
  benefStats: any[];
  triggeersStats: any[];
  tokenStats: Record<string, any>;
  activities?: any[];
};

/** Chart colours shared with the dashboard so the PDF reads like the UI. */
const CHART_PALETTE = [
  '#4A90E2',
  '#00796B',
  '#F5A623',
  '#9B59B6',
  '#F06292',
  '#26A69A',
  '#8D6E63',
  '#5C6BC0',
  '#FFB300',
  '#EF5350',
  '#7CB342',
  '#AB47BC',
];

/** Fixed colours for ids the dashboard always renders the same way. */
const CHART_COLORS_BY_LABEL: Record<string, string> = {
  yes: '#00796B',
  no: '#F5A623',
  male: '#4A90E2',
  female: '#F06292',
  completed: '#16A34A',
  'in progress': '#F59E0B',
  'not started': '#9CA3AF',
  delayed: '#DC2626',
  unknown: '#CFD8DC',
  others: '#90A4AE',
};

/**
 * `@types/pdfkit@0.17` predates `PDFDocument.arc`, which the runtime has had
 * since pdfkit 0.9, so the wedge is drawn through a loosely typed helper.
 * `arc` opens its own subpath, hence closing it back to the centre: that is
 * what turns a floating arc into a pie slice.
 */
const drawWedge = (
  doc: any,
  centerX: number,
  centerY: number,
  radius: number,
  start: number,
  end: number
): void => {
  doc
    .arc(centerX, centerY, radius, start, end)
    .lineTo(centerX, centerY)
    .closePath();
};

const UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** "ACTIVITIES_WITH_COMM_<uuid>" -> "ACTIVITIES_WITH_COMM" */
export const cleanStatName = (name: string) =>
  String(name ?? '')
    .replace(UUID_RE, '')
    .replace(/[_-]+$/g, '')
    .trim()
    .toUpperCase();

/** Turn a raw stat/bucket key into a human label, using the map when possible. */
export const humanize = (raw: unknown): string => {
  const text = String(raw ?? '')
    .replace(UUID_RE, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const key = text.replace(/\s/g, '_').toUpperCase();
  if (STAT_LABELS[key]) return STAT_LABELS[key];

  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(' ')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
};

const asNumber = (value: any): number | string => {
  const num = Number(value);
  return Number.isFinite(num) ? num : String(value ?? '');
};

const isFloodStat = (data: any) =>
  !!data &&
  typeof data === 'object' &&
  (Array.isArray(data.buckets) || Array.isArray(data.series));

const addFloodRows = (
  section: string,
  data: any,
  rows: ReportRow[],
  options: BucketOptions = {}
) => {
  const before = rows.length;
  const hidden = (options.hiddenIds ?? []).map((id) => id.toUpperCase());

  (data.buckets ?? []).forEach((bucket: any) => {
    const id = bucket?.id ?? bucket?.name;
    if (options.hideZeroBuckets && Number(bucket?.count ?? 0) <= 0) return;
    if (hidden.includes(String(id ?? '').toUpperCase())) return;
    rows.push({
      section,
      category: humanize(id),
      value: asNumber(bucket?.count ?? 0),
    });
  });

  (data.series ?? []).forEach((series: any) => {
    (series?.data ?? []).forEach((value: any, index: number) => {
      const category = data.categories?.[index] ?? index + 1;
      rows.push({
        section,
        category: `${humanize(series?.name)} / ${humanize(category)}`,
        value: asNumber(value),
      });
    });
  });

  if (rows.length === before) {
    rows.push({
      section,
      category: 'Answered',
      value: asNumber(data.answered ?? 0),
    });
  }
};

/** Recursively flatten nested objects so a cell never contains "[object Object]". */
const addObjectRows = (
  section: string,
  object: Record<string, any>,
  prefix: string,
  rows: ReportRow[],
  options: BucketOptions = {}
) => {
  Object.entries(object).forEach(([key, value]) => {
    const category = prefix ? `${prefix} / ${humanize(key)}` : humanize(key);

    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (isFloodStat(value)) addFloodRows(section, value, rows, options);
      else addObjectRows(section, value, category, rows, options);
      return;
    }

    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (item && typeof item === 'object') {
          addObjectRows(
            section,
            item,
            `${category} ${index + 1}`,
            rows,
            options
          );
        } else {
          rows.push({
            section,
            category: `${category} ${index + 1}`,
            value: asNumber(item),
          });
        }
      });
      return;
    }

    rows.push({ section, category, value: asNumber(value) });
  });
};

const addStatRows = (
  section: string,
  data: any,
  rows: ReportRow[],
  options: BucketOptions = {}
) => {
  if (data === null || data === undefined) return;

  if (isFloodStat(data)) {
    addFloodRows(section, data, rows, options);
    return;
  }

  if (Array.isArray(data)) {
    data.forEach((item: any, index) => {
      if (item && typeof item === 'object') {
        const raw =
          item.id ??
          item.name ??
          item.label ??
          item.category ??
          item.phase?.name ??
          `Item ${index + 1}`;
        const count =
          item.count ?? item.value ?? item.completedPercentage ?? item.total;
        if (count === undefined) {
          addObjectRows(section, item, humanize(raw), rows, options);
        } else {
          rows.push({
            section,
            category: humanize(raw),
            value: asNumber(count),
          });
        }
        return;
      }
      rows.push({
        section,
        category: `Item ${index + 1}`,
        value: asNumber(item),
      });
    });
    return;
  }

  if (typeof data === 'object') {
    addObjectRows(section, data, '', rows, options);
    return;
  }

  rows.push({ section, category: 'Total', value: asNumber(data) });
};

/** Flood-2026 charts are only rendered by the UI when `answered` is present. */
const floodStatHasData = (data: any): boolean => {
  if (!data || typeof data !== 'object') return false;
  const hasBuckets = Array.isArray(data.buckets) && data.buckets.length > 0;
  const hasSeries = Array.isArray(data.series) && data.series.length > 0;
  return (hasBuckets || hasSeries) && Number(data.answered ?? 0) > 0;
};

export const reportHasData = (
  definition: ReportDefinition,
  stats: DashboardStats,
  options: BuildReportRowsOptions = {}
): boolean => {
  if (definition.layout === 'activitiesOverview') {
    return (stats.activities ?? []).length > 0;
  }

  return definition.selections.some((selection) => {
    if (selection.source === 'tokenStats') {
      return Object.values(stats.tokenStats ?? {}).some(
        (value) => value !== null && value !== undefined && value !== ''
      );
    }
    const source =
      selection.source === 'benefStats'
        ? stats.benefStats
        : stats.triggeersStats;
    return (source ?? []).some((stat: any) => {
      if (!stat?.name) return false;
      if (selection.names && !selection.names.includes(stat.name)) return false;
      if (selection.prefixes) {
        if (selection.prefixes.includes('ACTIVITIES_') && options.projectId) {
          if (
            !stat.name.startsWith(
              `ACTIVITIES_${options.projectId.toUpperCase()}`
            )
          ) {
            return false;
          }
        } else if (
          !selection.prefixes.some((prefix) => stat.name.startsWith(prefix))
        ) {
          return false;
        }
      }
      if (definition.requiresFlood2026) return floodStatHasData(stat.data);
      return stat.data !== null && stat.data !== undefined;
    });
  });
};

const tokenRows = (stats: DashboardStats): ReportRow[] =>
  [
    'assignedTokens',
    'disbursedTokens',
    'pendingDisbursement',
    'redeemedTokens',
  ].map((key) => ({
    section: 'Token Stats',
    category: humanize(key),
    value: asNumber(stats.tokenStats?.[key] ?? 0),
  }));

/** Mirrors the dashboard's CommunicationAnalytics view model. */
const communicationRows = (
  stats: DashboardStats,
  projectId?: string
): ReportRow[] => {
  const triggerData = (name: string) =>
    stats.triggeersStats?.find((item) => item?.name?.includes(name))?.data;

  const activitiesWithComm = Number(
    triggerData('ACTIVITIES_WITH_COMM')?.count ?? 0
  );
  const activitiesAutomated = Number(
    triggerData('ACTIVITIES_AUTOMATED')?.count ?? 0
  );
  const commsStats = triggerData('COMMS_STATS') ?? {};
  const stakeholders = commsStats.stakeholder ?? {};
  const beneficiaries = commsStats.beneficiary ?? {};
  const suffix = projectId?.toUpperCase() ?? '';
  const stakeholderSessions = Number(
    triggerData(`STAKEHOLDERS_${suffix}`)?.sessionCount ?? 0
  );
  const beneficiarySessions = Number(
    triggerData(`BENEFICIARY_${suffix}`)?.sessionCount ?? 0
  );
  const totalStakeholders = Number(
    stats.benefStats?.find((stat) => stat?.name === 'STAKEHOLDERS_TOTAL')?.data
      ?.count ?? 0
  );

  const rows: ReportRow[] = [
    {
      section: 'Activities with Communication',
      category: 'Total',
      value: activitiesWithComm,
    },
    {
      section: 'Activities Automated',
      category: 'Total',
      value: activitiesAutomated,
    },
  ];

  const addGroup = (
    group: string,
    total: number,
    metrics: Array<[string, string | number]>
  ) => {
    rows.push({
      section: `${group} / Total Communication Sent`,
      category: 'Total Communication Sent',
      value: total,
    });
    metrics.forEach(([category, value]) =>
      rows.push({ section: group, category, value })
    );
  };

  addGroup('Stakeholders', stakeholderSessions, [
    ['Number of Stakeholders', totalStakeholders],
    ['AVC Successfully Sent', Number(stakeholders?.VOICE?.SUCCESS ?? 0)],
    ['SMS Successfully Sent', Number(stakeholders?.SMS?.SUCCESS ?? 0)],
    ['Delivery Failures', Number(stakeholders?.VOICE?.FAIL ?? 0)],
  ]);
  addGroup('Beneficiaries', beneficiarySessions, [
    ['AVC Successfully Sent', Number(beneficiaries?.VOICE?.SUCCESS ?? 0)],
    [
      'SMS Successfully Delivered',
      Number(beneficiaries?.SMS?.SUCCESS ?? 0) +
        Number(beneficiaries?.['Prabhu SMS']?.SUCCESS ?? 0),
    ],
    ['SMS and AVC Delivery Failures', Number(beneficiaries?.VOICE?.FAIL ?? 0)],
    ['Unique AVC Recipients', 0],
  ]);

  return rows;
};

/** Section label shown in the file, keyed off the backend report id. */
const sectionName = (definition: ReportDefinition, stat: any): string => {
  if (definition.id === 'overview') {
    return STAT_LABELS.ACTIVITIES_STATUS ?? 'Activities Status';
  }
  return STAT_LABELS[cleanStatName(stat.name)] ?? humanize(stat.name);
};

export const buildReportRows = (
  definition: ReportDefinition,
  stats: DashboardStats,
  options: BuildReportRowsOptions = {}
): ReportRow[] => {
  if (definition.id === 'token-stats') return tokenRows(stats);
  if (definition.id === 'communication-outreach') {
    return communicationRows(stats, options.projectId);
  }

  const rows: ReportRow[] = [];

  definition.selections.forEach((selection) => {
    if (selection.source === 'tokenStats') return;

    const source =
      selection.source === 'benefStats'
        ? stats.benefStats
        : stats.triggeersStats;

    (source ?? []).forEach((stat: any) => {
      if (!stat?.name) return;
      if (selection.names && !selection.names.includes(stat.name)) return;
      if (selection.prefixes) {
        // The dashboard main tab only shows ACTIVITIES_<current project id>.
        if (selection.prefixes.includes('ACTIVITIES_') && options.projectId) {
          if (
            !stat.name.startsWith(
              `ACTIVITIES_${options.projectId.toUpperCase()}`
            )
          ) {
            return;
          }
        } else if (
          !selection.prefixes.some((prefix) => stat.name.startsWith(prefix))
        ) {
          return;
        }
      }
      if (definition.requiresFlood2026 && !floodStatHasData(stat.data)) return;

      const bucketOptions: BucketOptions =
        definition.id === 'flood-survey-data'
          ? { hideZeroBuckets: true }
          : definition.requiresFlood2026
          ? { hiddenIds: ['GENDER_AND_SEXUAL_MINORITY'] }
          : {};

      addStatRows(
        sectionName(definition, stat),
        stat.data,
        rows,
        bucketOptions
      );
    });
  });

  return rows;
};

/** Fixed labels written by the file builders themselves, not by the tables. */
export const REPORT_FILE_LABELS = [
  'Dashboard Reports',
  'Project',
  'Generated',
  'Result',
  'Continued',
  'Other',
  'Total',
  'Answered',
  'No data available for this report.',
  'No data available for this table.',
];

/**
 * Strings a table may render, sent to the UI so it can reply with only the
 * translations this export needs (including values that came from the DB).
 */
export const collectReportLabels = (tables: ReportTable[]): string[] => {
  const labels = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.trim()) labels.add(value.trim());
  };

  tables.forEach((table) => {
    add(table.title);
    table.columns.forEach(add);
    table.rows.forEach((row) => row.forEach(add));
    (table.charts ?? []).forEach((chart) => {
      add(chart.title);
      chart.categories.forEach(add);
      chart.series.forEach((series) => add(series.name));
    });
  });

  return [...labels];
};

/**
 * Translate every user-visible value produced by the table shapers. The
 * shapers stay locale-agnostic; the export step owns the file's language.
 * Numeric cells become locale-formatted strings so PDF, DOCX and XLSX all
 * show the same Devanagari digits for a Nepali report.
 */
export const localizeTables = (
  tables: ReportTable[],
  locale: ReportLocale,
  translations: ReportTranslations = {}
): ReportTable[] => {
  const fmt = createReportFormatter(translations);
  return tables.map((table) => ({
    title:
      table.title === undefined ? undefined : fmt.text(table.title, locale),
    columns: table.columns.map((column) => fmt.text(column, locale)),
    rows: table.rows.map((row) =>
      row.map((cell) =>
        typeof cell === 'number'
          ? fmt.number(cell, locale)
          : fmt.text(cell, locale)
      )
    ),
    charts: table.charts?.map((chart) => ({
      ...chart,
      title:
        chart.title === undefined ? undefined : fmt.text(chart.title, locale),
      categories: chart.categories.map((category) =>
        fmt.text(category, locale)
      ),
      series: chart.series.map((series) => ({
        ...series,
        name: fmt.text(series.name, locale),
      })),
    })),
  }));
};

/** e.g. "November 5, 2026 at 2:07:34 PM" in the server's local timezone. */
export const formatGeneratedAt = (
  date = new Date(),
  locale: ReportLocale = 'en'
): string =>
  new Intl.DateTimeFormat(locale === 'ne' ? 'ne-NP' : 'en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  }).format(date);

const safeFilename = (value: string) =>
  value
    .replace(/[^a-z0-9-]+/gi, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();

const REPORT_MIME_TYPES: Record<ReportFormat, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

export const toReportFile = (
  buffer: Buffer,
  title: string,
  extension: ReportFormat,
  /** English fallback when a localized title has no Latin characters. */
  filenameBase?: string
): ReportFile => ({
  filename: `${
    safeFilename(title) ||
    safeFilename(filenameBase ?? '') ||
    'dashboard-report'
  }-${new Date().toISOString().slice(0, 10)}.${extension}`,
  mimeType: REPORT_MIME_TYPES[extension],
  base64: buffer.toString('base64'),
});

const excelColumnWidth = (tables: ReportTable[], column: number): number => {
  const values = tables.flatMap((table) => [
    table.columns[column] ?? '',
    ...table.rows.map((row) => row[column] ?? ''),
  ]);
  const longest = Math.max(...values.map((value) => String(value).length));
  return Math.min(60, Math.max(12, longest + 2));
};

/** Write one report (or many, in section order) into a single worksheet. */
export const buildExcelDocument = (
  document: ReportDocument,
  locale: ReportLocale = 'en'
): Buffer => {
  const fmt = createReportFormatter(document.translations);
  const tables = document.sections.flatMap((section) => section.tables);
  const rendered = tables.length
    ? tables
    : [
        {
          columns: [fmt.text('Result', locale)],
          rows: [[fmt.text('No data available for this report.', locale)]],
        },
      ];
  const maxColumns = Math.max(
    ...document.sections.flatMap((section) =>
      section.tables.map((table) => table.columns.length)
    ),
    1
  );

  // One worksheet with clearly separated blocks: some spreadsheet viewers
  // only open the first sheet, so multi-sheet workbooks hid every table but
  // the first one for those users.
  const data: any[][] = [
    [fmt.text(document.title, locale)],
    [fmt.text('Project', locale), document.projectName || '-'],
    [fmt.text('Generated', locale), formatGeneratedAt(undefined, locale)],
    [],
  ];
  const headerRows: Array<{ row: number; columns: number }> = [];

  document.sections.forEach((section) => {
    if (section.title) {
      headerRows.push({ row: data.length, columns: 1 });
      data.push([fmt.text(section.title, locale)]);
    }
    section.tables.forEach((table) => {
      if (table.title) data.push([table.title]);
      headerRows.push({ row: data.length, columns: table.columns.length });
      data.push(table.columns);
      table.rows.forEach((row) =>
        data.push(table.columns.map((_, column) => row[column] ?? ''))
      );
      data.push([]);
    });
  });

  const sheet = XLSX.utils.aoa_to_sheet(data);
  headerRows.forEach(({ row, columns }) => {
    for (let column = 0; column < columns; column++) {
      const address = XLSX.utils.encode_cell({ r: row, c: column });
      if (sheet[address]) sheet[address].s = { font: { bold: true } };
    }
  });
  sheet['!cols'] = Array.from({ length: maxColumns }, (_, column) => ({
    wch: excelColumnWidth(rendered, column),
  }));
  sheet['!merges'] = [
    {
      s: { r: 0, c: 0 },
      e: { r: 0, c: Math.max(maxColumns - 1, 0) },
    },
  ];

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Report');

  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
};

/** Single-report convenience wrapper; translations stay optional. */
export const buildExcel = (
  title: string,
  projectName: string,
  tables: ReportTable[],
  locale: ReportLocale = 'en',
  translations: ReportTranslations = {}
): Buffer =>
  buildExcelDocument(
    { title, projectName, sections: [{ tables }], translations },
    locale
  );

const DOCX_FONT = 'Mukta';

const docxRun = (
  value: ReportCell,
  options: { bold?: boolean; size?: number; color?: string } = {}
): TextRun =>
  new TextRun({
    text: String(value ?? ''),
    font: DOCX_FONT,
    ...options,
  });

const docxParagraph = (value: ReportCell): Paragraph =>
  new Paragraph({ children: [docxRun(value)] });

/** DOCX mirrors the XLSX layout: headings and tables, no charts. */
export const buildDocxDocument = async (
  document: ReportDocument,
  locale: ReportLocale = 'en'
): Promise<Buffer> => {
  const fmt = createReportFormatter(document.translations);
  const children: Array<Paragraph | Table> = [
    new Paragraph({
      text: fmt.text(document.title, locale),
      heading: HeadingLevel.TITLE,
    }),
    docxParagraph(
      `${fmt.text('Project', locale)}: ${document.projectName || '-'}`
    ),
    docxParagraph(
      `${fmt.text('Generated', locale)}: ${formatGeneratedAt(
        undefined,
        locale
      )}`
    ),
  ];

  document.sections.forEach((section) => {
    if (section.title) {
      children.push(
        new Paragraph({
          text: fmt.text(section.title, locale),
          heading: HeadingLevel.HEADING_1,
        })
      );
    }
    section.tables.forEach((table) => {
      if (table.title) {
        children.push(
          new Paragraph({
            text: table.title,
            heading: HeadingLevel.HEADING_2,
          })
        );
      }
      const grid = [
        table.columns.map((column) => column),
        ...table.rows.map((row) =>
          table.columns.map((_, column) => row[column] ?? '')
        ),
      ];
      children.push(
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: grid.map(
            (cells, index) =>
              new TableRow({
                tableHeader: index === 0,
                children: cells.map(
                  (cell) =>
                    new TableCell({
                      children: [
                        new Paragraph({
                          alignment:
                            typeof cell === 'number'
                              ? AlignmentType.RIGHT
                              : AlignmentType.LEFT,
                          children: [docxRun(cell, { bold: index === 0 })],
                        }),
                      ],
                    })
                ),
              })
          ),
        })
      );
      children.push(docxParagraph(''));
    });
  });

  const doc = new Document({
    styles: {
      default: {
        document: { run: { font: DOCX_FONT, size: 20 } },
      },
    },
    sections: [{ children }],
  });
  return Packer.toBuffer(doc);
};

/** Single-report convenience wrapper for the DOCX format. */
export const buildDocx = (
  title: string,
  projectName: string,
  tables: ReportTable[],
  locale: ReportLocale = 'en',
  translations: ReportTranslations = {}
): Promise<Buffer> =>
  buildDocxDocument(
    { title, projectName, sections: [{ tables }], translations },
    locale
  );

export const buildPdfDocument = (
  document: ReportDocument,
  locale: ReportLocale = 'en'
): Promise<Buffer> => {
  const fmt = createReportFormatter(document.translations);
  return new Promise((resolve, reject) => {
    const title = fmt.text(document.title, locale);
    const doc = new PDFDocument({
      size: 'A4',
      margin: 40,
      bufferPages: true,
      info: { Title: title },
    });

    let regularFont = 'Helvetica';
    let boldFont = 'Helvetica-Bold';
    const fonts = locale === 'ne' ? resolveFontPaths() : null;
    if (fonts) {
      try {
        doc.registerFont('Report', fonts.regular);
        doc.registerFont('Report-Bold', fonts.bold);
        regularFont = 'Report';
        boldFont = 'Report-Bold';
      } catch {
        // Keep Helvetica if the font files cannot be registered.
      }
    }

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const margin = 40;
    const pageWidth = doc.page.width - margin * 2;
    const headerHeight = 24;
    const rowPadding = 7;
    const tableGap = 24;

    const tables = document.sections.flatMap((section) => section.tables);
    const sections: ReportSection[] = tables.length
      ? document.sections
      : [
          {
            tables: [
              {
                columns: [fmt.text('Result', locale)],
                rows: [
                  [fmt.text('No data available for this report.', locale)],
                ],
              },
            ],
          },
        ];

    const widthsFor = (table: ReportTable): number[] => {
      const raw = table.columns.map((header, column) => {
        const longest = Math.max(
          String(header ?? '').length,
          ...table.rows.map((row) => String(row[column] ?? '').length)
        );
        return Math.min(pageWidth * 0.42, Math.max(50, longest * 4.2 + 14));
      });
      const scale = pageWidth / raw.reduce((sum, width) => sum + width, 0);
      const widths = raw.map((width) =>
        Math.max(42, Math.round(width * scale))
      );
      widths[widths.length - 1] +=
        pageWidth - widths.reduce((sum, width) => sum + width, 0);
      return widths;
    };

    const drawTableTitle = (y: number, table: ReportTable) => {
      if (!table.title) return y;
      doc
        .fillColor('#111827')
        .font(boldFont)
        .fontSize(10)
        .text(table.title, margin, y, { width: pageWidth });
      return y + 16;
    };

    const drawHeader = (
      y: number,
      table: ReportTable,
      widths: number[]
    ): number => {
      doc.rect(margin, y, pageWidth, headerHeight).fill('#E9EEF5');
      doc.fillColor('#1F2937').font(boldFont).fontSize(8.5);
      let x = margin + 5;
      table.columns.forEach((label, column) => {
        doc.text(String(label), x, y + 6, {
          width: widths[column] - 10,
          height: headerHeight - 8,
          ellipsis: true,
        });
        x += widths[column];
      });
      return y + headerHeight;
    };

    const chartGap = 20;

    const chartColor = (label: string, index: number): string =>
      CHART_COLORS_BY_LABEL[
        fmt
          .canonical(
            String(label ?? ''),
            locale,
            Object.keys(CHART_COLORS_BY_LABEL)
          )
          .trim()
          .toLowerCase()
      ] ?? CHART_PALETTE[index % CHART_PALETTE.length];

    type DonutSlice = { label: string; value: number; color: string };

    /**
     * Slices for a single-list donut. A list of seven or more collapses any
     * slice worth less than 2% of the total into one "Other" slice, so long
     * lists (bank accounts, information channels) stay readable as a pie.
     */
    const donutSlices = (chart: ReportChart): DonutSlice[] => {
      const slices: DonutSlice[] = chart.categories.map((category, index) => ({
        label: String(category ?? ''),
        value: Math.max(Number(chart.series[0].values[index]) || 0, 0),
        color: chartColor(String(category ?? ''), index),
      }));
      const total = slices.reduce((sum, slice) => sum + slice.value, 0);
      if (slices.length <= 6 || total <= 0) return slices;

      const tiny = slices.filter(
        (slice) => slice.value > 0 && slice.value / total < 0.02
      );
      if (!tiny.length) return slices;

      return [
        ...slices.filter((slice) => !tiny.includes(slice)),
        {
          label: fmt.text('Other', locale),
          value: tiny.reduce((sum, slice) => sum + slice.value, 0),
          color: '#9CA3AF',
        },
      ];
    };

    const drawSlices = (
      centerX: number,
      centerY: number,
      radius: number,
      total: number,
      slices: DonutSlice[]
    ): void => {
      if (total <= 0) {
        doc.circle(centerX, centerY, radius).fill('#E5E7EB');
        return;
      }

      let start = -Math.PI / 2;
      slices.forEach((slice) => {
        if (slice.value <= 0) return;
        const end = start + (slice.value / total) * Math.PI * 2;
        drawWedge(doc, centerX, centerY, radius, start, end);
        doc.fill(slice.color);
        start = end;
      });
      // White core turns the pie into the donut the dashboard shows.
      doc.circle(centerX, centerY, radius * 0.58).fill('#FFFFFF');
    };

    /** Row height in a donut grid: label, ring, and its own legend column. */
    const gridCellHeight = (seriesCount: number): number =>
      16 + Math.max(72, seriesCount * 13) + 8;

    /** Single-donut height (title excluded) — mirrors `drawDonut`'s return. */
    const measureDonut = (chart: ReportChart): number =>
      Math.max(112, donutSlices(chart).length * 14 + 8);

    const drawDonut = (y: number, chart: ReportChart): number => {
      const slices = donutSlices(chart);
      const total = slices.reduce((sum, slice) => sum + slice.value, 0);
      const radius = 50;
      const centerX = margin + radius + 6;
      const centerY = y + radius + 6;

      drawSlices(centerX, centerY, radius, total, slices);

      let legendY = y + 4;
      const legendX = margin + radius * 2 + 22;
      const legendWidth = pageWidth - (legendX - margin) - 14;
      doc.font(regularFont).fontSize(8);
      slices.forEach((slice) => {
        const share = total > 0 ? Math.round((slice.value / total) * 100) : 0;
        doc.rect(legendX, legendY + 2, 8, 8).fill(slice.color);
        doc
          .fillColor('#374151')
          .text(
            `${slice.label}  ${fmt.number(slice.value, locale)} (${fmt.number(
              share,
              locale
            )}%)`,
            legendX + 12,
            legendY,
            { width: legendWidth, height: 11, ellipsis: true }
          );
        legendY += 14;
      });

      return y + Math.max(radius * 2 + 12, legendY - y + 4);
    };

    /**
     * One small donut per row — two dimensions a single pie cannot show. A
     * category table can hold dozens of rows, so rings are drawn in chunks
     * that fit the remaining page and continued on fresh pages.
     */
    const drawDonutGrid = (
      y: number,
      chart: ReportChart,
      heading: string
    ): number => {
      const columns = 2;
      const gap = 14;
      const cellWidth = (pageWidth - gap * (columns - 1)) / columns;
      const cellHeight = gridCellHeight(chart.series.length);
      const radius = 36;
      const bottom = doc.page.height - margin - 24;
      let continued = false;

      const writeHeading = (): void => {
        if (!heading) return;
        doc
          .fillColor('#111827')
          .font(boldFont)
          .fontSize(10)
          .text(
            continued
              ? `${heading} (${fmt.text('Continued', locale)})`
              : heading,
            margin,
            y,
            { width: pageWidth }
          );
        y += 16;
      };

      if (y + (heading ? 16 : 0) + cellHeight + 8 > bottom) {
        doc.addPage();
        y = margin;
      }
      writeHeading();

      let index = 0;
      while (index < chart.categories.length) {
        const rows = Math.max(1, Math.floor((bottom - y - 8) / cellHeight));
        const take = Math.min(chart.categories.length - index, rows * columns);
        const cursorEnd = y;

        for (let offset = 0; offset < take; offset += 1) {
          const position = index + offset;
          const cellX = margin + (offset % columns) * (cellWidth + gap);
          const cursor = cursorEnd + Math.floor(offset / columns) * cellHeight;
          const category = chart.categories[position];

          doc
            .fillColor('#1F2937')
            .font(boldFont)
            .fontSize(8.5)
            .text(String(category), cellX, cursor, {
              width: cellWidth,
              height: 12,
              ellipsis: true,
            });

          const slices: DonutSlice[] = chart.series.map(
            (series, seriesIndex) => ({
              label: series.name,
              value: Math.max(Number(series.values[position]) || 0, 0),
              color: chartColor(series.name, seriesIndex),
            })
          );
          const total = slices.reduce((sum, slice) => sum + slice.value, 0);
          const centerX = cellX + 8 + radius;
          const centerY = cursor + 16 + radius;
          drawSlices(centerX, centerY, radius, total, slices);

          const legendX = centerX + radius + 12;
          const legendWidth = cellWidth - (legendX - cellX) - 4;
          let legendY = cursor + 16;
          doc.font(regularFont).fontSize(7.5);
          slices.forEach((slice) => {
            const share =
              total > 0 ? Math.round((slice.value / total) * 100) : 0;
            doc.rect(legendX, legendY + 2, 7, 7).fill(slice.color);
            doc
              .fillColor('#374151')
              .text(
                `${slice.label}  ${fmt.number(
                  slice.value,
                  locale
                )} (${fmt.number(share, locale)}%)`,
                legendX + 11,
                legendY,
                { width: legendWidth - 11, height: 10, ellipsis: true }
              );
            legendY += 13;
          });
        }

        y = cursorEnd + Math.ceil(take / columns) * cellHeight + 8;
        index += take;
        if (index < chart.categories.length) {
          doc.addPage();
          y = margin;
          continued = true;
          writeHeading();
        }
      }

      return y;
    };

    const drawChart = (
      y: number,
      chart: ReportChart,
      /** Table title; identical chart titles would only repeat it. */
      tableTitle?: string
    ): number => {
      const hasValue = chart.series.some((series) =>
        series.values.some((value) => Number(value) > 0)
      );
      if (!chart.categories.length || !chart.series.length || !hasValue) {
        return y;
      }

      const heading =
        chart.title && chart.title !== tableTitle ? chart.title : '';

      if (chart.kind === 'donut') {
        const needed = (heading ? 16 : 0) + measureDonut(chart);
        if (y + needed > doc.page.height - margin - 24) {
          doc.addPage();
          y = margin;
        }
        if (heading) {
          doc
            .fillColor('#111827')
            .font(boldFont)
            .fontSize(10)
            .text(heading, margin, y, { width: pageWidth });
          y += 16;
        }
        return drawDonut(y, chart) + chartGap;
      }

      // A donut grid paginates its own rows (a category breakdown can be long).
      return drawDonutGrid(y, chart, heading) + chartGap;
    };

    const drawCharts = (y: number, table: ReportTable): number => {
      let cursor = y;
      (table.charts ?? []).forEach((chart) => {
        cursor = drawChart(cursor, chart, table.title);
      });
      return cursor;
    };

    const drawTitle = () => {
      doc
        .fillColor('#111827')
        .font(boldFont)
        .fontSize(16)
        .text(title, margin, margin, { width: pageWidth });
      doc
        .fillColor('#4B5563')
        .font(regularFont)
        .fontSize(9)
        .text(
          `${fmt.text('Project', locale)}: ${document.projectName || '-'}`,
          margin,
          margin + 24
        )
        .text(
          `${fmt.text('Generated', locale)}: ${formatGeneratedAt(
            undefined,
            locale
          )}`,
          margin,
          margin + 37
        );
    };

    const drawTable = (startY: number, table: ReportTable): number => {
      const widths = widthsFor(table);
      const bottom = doc.page.height - margin - 20;
      // A chart can consume the rest of a page; never strand its table header
      // there with no rows underneath it.
      if (startY + 16 > bottom) {
        doc.addPage();
        startY = margin;
      }
      let y = drawTableTitle(startY, table);
      y = drawCharts(y, table);
      if (y + headerHeight + 20 > bottom) {
        doc.addPage();
        y = drawTableTitle(margin, table);
      }
      y = drawHeader(y, table, widths);

      if (!table.rows.length) {
        doc.fillColor('#6B7280').font(regularFont).fontSize(9);
        doc.text(
          fmt.text('No data available for this table.', locale),
          margin,
          y + 10
        );
        return y + 30;
      }

      table.rows.forEach((row, index) => {
        doc.font(regularFont).fontSize(8);
        const heights = widths.map((width, column) =>
          doc.heightOfString(String(row[column] ?? ''), {
            width: width - 10,
          })
        );
        const height = Math.max(...heights, 10) + rowPadding;

        if (y + height > doc.page.height - margin - 20) {
          doc.addPage();
          y = drawTableTitle(margin, table);
          y = drawHeader(y, table, widths);
          doc.fillColor('#1F2937').font(regularFont).fontSize(8);
        }

        if (index % 2 === 1) {
          doc.rect(margin, y, pageWidth, height).fill('#F7F9FC');
        }

        doc.fillColor('#1F2937').font(regularFont).fontSize(8);
        let x = margin + 5;
        widths.forEach((width, column) => {
          doc.text(String(row[column] ?? ''), x, y + rowPadding / 2, {
            width: width - 10,
          });
          x += width;
        });
        y += height;
      });

      return y + tableGap;
    };

    try {
      drawTitle();
      let y = margin + 62;
      sections.forEach((section) => {
        if (section.title) {
          if (y > doc.page.height - margin - 40) {
            doc.addPage();
            y = margin;
          }
          doc
            .fillColor('#111827')
            .font(boldFont)
            .fontSize(12)
            .text(fmt.text(section.title, locale), margin, y, {
              width: pageWidth,
            });
          y += 22;
        }
        section.tables.forEach((table) => {
          y = drawTable(y, table);
        });
      });

      const range = doc.bufferedPageRange();
      for (let page = 0; page < range.count; page++) {
        doc.switchToPage(page);
        doc.fillColor('#9CA3AF').font(regularFont).fontSize(7);
        doc.text(
          fmt.page(page + 1, range.count, locale),
          margin,
          doc.page.height - margin - 12,
          { width: pageWidth, align: 'right' }
        );
      }

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
};

/** Single-report convenience wrapper; translations stay optional. */
export const buildPdf = (
  title: string,
  projectName: string,
  tables: ReportTable[],
  locale: ReportLocale = 'en',
  translations: ReportTranslations = {}
): Promise<Buffer> =>
  buildPdfDocument(
    { title, projectName, sections: [{ tables }], translations },
    locale
  );
