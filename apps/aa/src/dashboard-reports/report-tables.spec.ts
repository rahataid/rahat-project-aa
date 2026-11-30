import * as XLSX from 'xlsx-js-style';
import {
  buildDocx,
  buildExcel,
  buildExcelDocument,
  buildPdf,
  DashboardStats,
  formatGeneratedAt,
  localizeTables,
  ReportChart,
  reportHasData,
  toReportFile,
} from './report-file.builder';
import {
  localizeDigits,
  normalizeTranslations,
  reportNumber,
  reportPageLabel,
  reportText,
} from './report-labels';
import { buildReportTables } from './report-tables';
import { DASHBOARD_REPORT_DEFINITIONS } from './report.config';

const definition = (id: string) => {
  const found = DASHBOARD_REPORT_DEFINITIONS.find((item) => item.id === id);
  if (!found) throw new Error(`Missing report definition: ${id}`);
  return found;
};

const emptyStats = (): DashboardStats => ({
  benefStats: [],
  triggeersStats: [],
  tokenStats: {},
});

/** The UI sends these pairs from messages/en.json + messages/ne.json. */
const neTranslations: Record<string, string> = {
  Summary: 'सिंहावलोकन',
  Metric: 'संकेतक',
  Count: 'संख्या',
  Value: 'संख्या',
  'Total Respondents': 'कुल उत्तरदाताहरू',
  'Gender Distribution': 'लैङ्गिक वितरण',
  Male: 'पुरुष',
  Female: 'महिला',
  Completed: 'सम्पन्न भयो',
  Remaining: 'बाँकी',
  Community: 'समुदाय',
  'FM Radio': 'एफ.एम. रेडियो',
  'Mobile Phone SMS': 'मोबाइल फोन एसएमएस',
  Newspaper: 'पत्रिका',
  "People's Representatives": 'जनप्रतिनिधि',
  Relatives: 'नातेदार',
  'Social Media': 'सामाजिक सञ्जाल',
};

describe('buildReportTables', () => {
  it('exports project overview as phase rows with totals', () => {
    const stats: DashboardStats = {
      ...emptyStats(),
      triggeersStats: [
        {
          name: 'ACTIVITIES_11111111-1111-1111-1111-111111111111',
          data: [
            {
              phase: { name: 'PREPAREDNESS' },
              totalActivities: 10,
              totalCompletedActivities: 4,
              completedPercentage: 40,
            },
            {
              phase: { name: 'RESPONSE' },
              totalActivities: 20,
              totalCompletedActivities: 15,
              completedPercentage: 75,
            },
          ],
        },
      ],
    };

    const tables = buildReportTables(definition('overview'), stats, {
      projectId: '11111111-1111-1111-1111-111111111111',
    });

    expect(tables).toHaveLength(1);
    expect(tables[0].columns).toEqual([
      'Phase',
      'Total Activities',
      'Completed Activities',
      'Completion %',
    ]);
    expect(tables[0].rows).toEqual([
      ['Preparedness', 10, 4, 40],
      ['Response', 20, 15, 75],
      ['TOTAL', 30, 19, 63.3],
    ]);
  });

  it('exports activity overview as summary, phase and category tables', async () => {
    const stats: DashboardStats = {
      ...emptyStats(),
      activities: [
        {
          status: 'COMPLETED',
          phase: { name: 'PREPAREDNESS' },
          category: { name: 'Awareness' },
          isAutomated: true,
          activityCommunication: [{ id: 1 }],
        },
        {
          status: 'NOT_STARTED',
          phase: { name: 'PREPAREDNESS' },
          category: { name: 'Awareness' },
        },
        {
          status: 'DELAYED',
          phase: 'RESPONSE',
          category: 'Relief',
        },
      ],
    };

    const report = definition('activity-overview');
    expect(reportHasData(report, emptyStats())).toBe(false);
    expect(reportHasData(report, stats)).toBe(true);

    const tables = buildReportTables(report, stats);
    expect(tables.map((table) => table.title)).toEqual([
      'Summary',
      'Activity Status by Phase',
      'Activity Status by Category',
    ]);
    expect(tables[0].rows).toEqual([
      ['Total Activities', 3],
      ['Completed', 1],
      ['In Progress', 0],
      ['Not Started', 1],
      ['Delayed', 1],
      ['Automated', 1],
      ['Manual', 2],
      ['With Communication', 1],
    ]);
    expect(tables[1].columns).toEqual([
      'Phase',
      'Completed',
      'In Progress',
      'Not Started',
      'Delayed',
      'Total',
    ]);
    expect(tables[1].rows[0]).toEqual(['Preparedness', 1, 0, 1, 0, 2]);
    expect(tables[1].rows.at(-1)).toEqual(['TOTAL', 1, 0, 1, 1, 3]);
    expect(tables[2].rows[0]).toEqual(['Awareness', 1, 0, 1, 0, 2]);
    expect(tables[2].rows.at(-1)).toEqual(['TOTAL', 1, 0, 1, 1, 3]);

    // PDF charts mirror the tab: a status donut, then a ring per phase/category.
    expect(tables.map((table) => table.charts?.[0]?.kind)).toEqual([
      'donut',
      'donutGrid',
      'donutGrid',
    ]);
    expect(tables[0].charts?.[0]).toMatchObject({
      title: 'Activity Status',
      categories: ['Completed', 'In Progress', 'Not Started', 'Delayed'],
      series: [{ name: 'Activities', values: [1, 0, 1, 1] }],
    });
    expect(tables[1].charts?.[0]).toMatchObject({
      categories: ['Preparedness', 'Response'],
      series: [
        { name: 'Completed', values: [1, 0] },
        { name: 'In Progress', values: [0, 0] },
        { name: 'Not Started', values: [1, 0] },
        { name: 'Delayed', values: [0, 1] },
      ],
    });
    expect(tables[2].charts?.[0].categories).toEqual(['Awareness', 'Relief']);

    const workbook = XLSX.read(
      buildExcel('Activity Overview', 'Flood 2026', tables),
      {
        type: 'buffer',
      }
    );
    expect(workbook.SheetNames).toEqual(['Report']);
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets.Report, {
      header: 1,
    }) as unknown[][];
    expect(rows.some((row) => row[0] === 'Activity Status by Phase')).toBe(
      true
    );
    expect(rows.some((row) => row[0] === 'Activity Status by Category')).toBe(
      true
    );

    // Charts are PDF-only: the workbook must be byte-identical without them.
    const withoutCharts = buildExcel(
      'Activity Overview',
      'Flood 2026',
      tables.map(({ charts, ...table }) => table)
    );
    expect(
      buildExcel('Activity Overview', 'Flood 2026', tables).equals(
        withoutCharts
      )
    ).toBe(true);

    expect(
      Buffer.isBuffer(await buildPdf('Activity Overview', 'Flood 2026', tables))
    ).toBe(true);
  });

  it('keeps flood series separate and includes denominators', () => {
    const stats: DashboardStats = {
      ...emptyStats(),
      benefStats: [
        {
          name: 'FLOOD26_POPULATION_BY_GENDER',
          data: {
            total: 100,
            answered: 98,
            buckets: [
              { id: 'MALE', count: 50 },
              { id: 'GENDER_AND_SEXUAL_MINORITY', count: 2 },
            ],
          },
        },
        {
          name: 'FLOOD26_POPULATION_BY_AGE_GENDER',
          data: {
            total: 100,
            answered: 90,
            categories: ['0-2', '2-5'],
            series: [
              { name: 'MALE', data: [4, 5] },
              { name: 'FEMALE', data: [3, 6] },
            ],
          },
        },
      ],
    };

    const tables = buildReportTables(definition('flood26Demographics'), stats);

    expect(tables).toHaveLength(1);
    expect(tables[0].columns).toEqual([
      'Chart',
      'Category / Response',
      'Series',
      'Count',
      'Total',
      'Answered',
      'Multi',
    ]);
    expect(tables[0].rows).toEqual([
      ['Population by gender', 'Male', '', 50, 100, 98, 'No'],
      ['Population by age and gender', '0–2 yrs', 'Male', 4, 100, 90, 'No'],
      ['Population by age and gender', '2–5 yrs', 'Male', 5, 100, 90, 'No'],
      ['Population by age and gender', '0–2 yrs', 'Female', 3, 100, 90, 'No'],
      ['Population by age and gender', '2–5 yrs', 'Female', 6, 100, 90, 'No'],
    ]);
  });

  it('renders flood 2026 series as donut grids and buckets as donuts', () => {
    const stats: DashboardStats = {
      ...emptyStats(),
      benefStats: [
        {
          name: 'FLOOD26_HOUSEHOLD_KPIS',
          data: {
            buckets: [{ id: 'HOUSEHOLDS', count: 10 }],
            total: 10,
            answered: 10,
          },
        },
        {
          name: 'FLOOD26_HOUSEHOLD_LEADERSHIP',
          data: {
            buckets: [
              { id: 'MALE', count: 6 },
              { id: 'FEMALE', count: 4 },
            ],
            total: 10,
            answered: 10,
          },
        },
        {
          name: 'FLOOD26_POPULATION_BY_AGE_GENDER',
          data: {
            categories: ['0-2', '2-5'],
            series: [
              { name: 'MALE', data: [1, 2] },
              { name: 'FEMALE', data: [3, 4] },
            ],
            total: 10,
            answered: 10,
          },
        },
      ],
    };

    const tables = buildReportTables(definition('flood26Demographics'), stats);

    // The KPI stat is a card row in the UI, so it stays chart-less.
    expect(
      tables[0].charts?.map((chart) => `${chart.title} (${chart.kind})`)
    ).toEqual([
      'Population by age and gender (donutGrid)',
      'Household leadership (donut)',
    ]);
    expect(tables[0].charts?.[1].series[0].values).toEqual([6, 4]);
  });

  it('charts every generic section as a donut, whatever its slice count', () => {
    const stats: DashboardStats = {
      ...emptyStats(),
      benefStats: [
        {
          name: 'COOLING_APPLIANCES_AVAILABLE_AT_HOME',
          data: [
            { id: 'YES', count: 60 },
            { id: 'NO', count: 40 },
          ],
        },
        {
          name: 'TYPE_OF_HOUSE',
          data: [
            { id: 'PACCA', count: 5 },
            { id: 'KACCHA', count: 3 },
            { id: 'TEMPORARY', count: 2 },
          ],
        },
      ],
    };

    const tables = buildReportTables(definition('heatwave-survey-data'), stats);

    expect(tables[0].charts?.map((chart) => chart.kind)).toEqual([
      'donut',
      'donut',
    ]);
    expect(tables[0].charts?.[0]).toMatchObject({
      title: 'Cooling Appliances at Home',
      categories: ['Yes', 'No'],
      series: [{ name: 'Count', values: [60, 40] }],
    });
  });

  it('renders unavailable communication metrics as N/A', () => {
    const tables = buildReportTables(
      definition('communication-outreach'),
      emptyStats(),
      { projectId: 'abc' }
    );

    expect(tables[0].columns).toEqual(['Metric', 'Value']);
    expect(tables[1].columns).toEqual(['Audience', 'Metric', 'Value']);
    expect(tables[1].rows).toContainEqual([
      'Beneficiaries',
      'Unique AVC Recipients',
      'N/A',
    ]);
  });
});

describe('report file builders', () => {
  const tables = [
    {
      title: 'Activities Status',
      columns: [
        'Phase',
        'Total Activities',
        'Completed Activities',
        'Completion %',
      ],
      rows: [['Preparedness', 10, 4, 40]],
    },
  ];

  it('formats the generated timestamp in long form', () => {
    expect(formatGeneratedAt(new Date('2026-11-05T08:37:34Z'))).toMatch(
      /^November 5, 2026 at \d{1,2}:\d{2}:\d{2} [AP]M$/
    );
  });

  it('writes every table into one sheet with its own bold header', () => {
    const multiTable = [
      ...tables,
      {
        title: 'Summary',
        columns: ['Metric', 'Value'],
        rows: [['Households', 120]],
      },
    ];
    const buffer = buildExcel('Project Overview', 'Flood 2026', multiTable);
    expect(Buffer.isBuffer(buffer)).toBe(true);

    const workbook = XLSX.read(buffer, { type: 'buffer' });
    expect(workbook.SheetNames).toEqual(['Report']);
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets.Report, {
      header: 1,
    }) as unknown[][];
    expect(rows.some((row) => row[0] === 'Activities Status')).toBe(true);
    expect(rows.some((row) => row[0] === 'Summary')).toBe(true);
    expect(rows.some((row) => row[0] === 'Metric' && row[1] === 'Value')).toBe(
      true
    );
  });

  it('writes a PDF containing all tables', async () => {
    const buffer = await buildPdf('Project Overview', 'Flood 2026', tables);
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.length).toBeGreaterThan(0);
  });

  it('draws every chart kind in the PDF', async () => {
    const charts: ReportChart[] = [
      {
        kind: 'donut',
        title: 'Status',
        categories: ['Yes', 'No'],
        series: [{ name: 'Count', values: [6, 4] }],
      },
      {
        kind: 'donut',
        title: 'Banks',
        categories: ['A', 'B', 'C'],
        series: [{ name: 'Count', values: [1, 2, 3] }],
      },
      {
        kind: 'donutGrid',
        title: 'Phase',
        categories: ['Preparedness', 'Response'],
        series: [
          { name: 'Completed', values: [1, 2] },
          { name: 'Delayed', values: [1, 0] },
        ],
      },
      {
        kind: 'donutGrid',
        title: 'Impact',
        categories: ['Flood', 'Fire'],
        series: [
          { name: 'Yes', values: [3, 1] },
          { name: 'No', values: [2, 4] },
        ],
      },
    ];

    const plain = await buildPdf('Project Overview', 'Flood 2026', tables);
    const drawn = await buildPdf('Project Overview', 'Flood 2026', [
      { ...tables[0], charts },
    ]);

    expect(Buffer.isBuffer(drawn)).toBe(true);
    // Every chart adds ink; a broken renderer would draw nothing at all.
    expect(drawn.length).toBeGreaterThan(plain.length);
  });
});

describe('localized and multi-report exports', () => {
  const stats: DashboardStats = {
    ...emptyStats(),
    benefStats: [
      {
        name: 'TOTAL_RESPONDENTS',
        data: { count: 12 },
      },
      {
        name: 'BENEFICIARY_GENDER',
        data: {
          buckets: [
            { id: 'MALE', count: 6 },
            { id: 'FEMALE', count: 4 },
          ],
        },
      },
    ],
  };

  it('translates table headings, rows and chart labels for Nepali', () => {
    const tables = buildReportTables(
      definition('beneficiary-demographics'),
      stats
    );
    const nepali = localizeTables(tables, 'ne', neTranslations);

    expect(nepali[0].title).toBe('सिंहावलोकन');
    expect(nepali[0].columns).toEqual(['संकेतक', 'संख्या']);
    expect(nepali[0].rows[0][0]).toBe('कुल उत्तरदाताहरू');
    // Counts follow the locale too, not just the labels around them.
    expect(nepali[0].rows[0][1]).toBe('१२');
    expect(nepali[1].title).toBe('लैङ्गिक वितरण');
    expect(nepali[1].rows.map((row) => row[0])).toEqual(['पुरुष', 'महिला']);
    expect(nepali[1].charts?.[0].series[0].name).toBe('संख्या');
    expect(tables[1].rows[0][0]).toBe('Male');
  });

  it('translates DB-sourced values that never appear in backend source code', () => {
    // These come from survey buckets in the database, so a map built only from
    // backend string literals would miss them. The UI en/ne messages cover them.
    const sources = [
      'Community',
      'FM Radio',
      'Mobile Phone SMS',
      'Newspaper',
      "People's Representatives",
      'Relatives',
      'Social Media',
    ];
    const localized = localizeTables(
      [{ columns: ['Response'], rows: sources.map((value) => [value]) }],
      'ne',
      neTranslations
    );

    expect(localized[0].rows.map((row) => row[0])).toEqual([
      'समुदाय',
      'एफ.एम. रेडियो',
      'मोबाइल फोन एसएमएस',
      'पत्रिका',
      'जनप्रतिनिधि',
      'नातेदार',
      'सामाजिक सञ्जाल',
    ]);
  });

  it('has no backend dictionary: untranslated text is passed through', () => {
    expect(reportText('Community', 'ne')).toBe('Community');
    expect(normalizeTranslations({ Community: 'समुदाय', Broken: 5 })).toEqual({
      Community: 'समुदाय',
    });
  });

  it('formats timestamps, page numbers and chart values with Devanagari digits for Nepali', () => {
    expect(formatGeneratedAt(new Date('2026-11-05T08:37:34Z'), 'ne')).toMatch(
      /[०१२३४५६७८९]/
    );
    expect(reportPageLabel(2, 5, 'ne')).toBe('पृष्ठ २ / ५');
    expect(reportPageLabel(2, 5, 'en')).toBe('Page 2 of 5');

    // e.g. "सम्पन्न भयो १ (२५%)" in a donut legend — the label is translated
    // by reportText and the digits by reportNumber before they are joined.
    expect(reportText('Completed', 'ne', neTranslations)).toBe('सम्पन्न भयो');
    expect(reportText('Remaining', 'ne', neTranslations)).toBe('बाँकी');
    expect(localizeDigits('Completed 1 (25%)')).toBe('Completed १ (२५%)');
    expect(reportNumber(25, 'ne')).toBe('२५');
    expect(reportNumber(25, 'en')).toBe('25');
  });

  it('writes all selected reports into one workbook with section headings', () => {
    const section = (title: string) => ({
      title,
      tables: [
        {
          columns: ['Metric', 'Value'],
          rows: [['Households', 120]],
        },
      ],
    });
    const buffer = buildExcelDocument(
      {
        title: 'Dashboard Reports',
        projectName: 'Flood 2026',
        sections: [section('Project Overview'), section('Activity Overview')],
      },
      'en'
    );
    const rows = XLSX.utils.sheet_to_json(
      XLSX.read(buffer, { type: 'buffer' }).Sheets.Report,
      { header: 1 }
    ) as unknown[][];

    expect(rows.some((row) => row[0] === 'Project Overview')).toBe(true);
    expect(rows.some((row) => row[0] === 'Activity Overview')).toBe(true);
  });

  it('generates a DOCX file with the Word MIME type', async () => {
    const docxTables = [
      {
        title: 'Summary',
        columns: ['Metric', 'Value'],
        rows: [['Households', 120]],
      },
    ];
    const buffer = await buildDocx(
      'Project Overview',
      'Flood 2026',
      docxTables,
      'ne',
      neTranslations
    );

    // DOCX is a ZIP container; PK is its magic number.
    expect(Buffer.isBuffer(buffer)).toBe(true);
    expect(buffer.subarray(0, 2).toString()).toBe('PK');
    expect(
      toReportFile(buffer, ' ड्यासबोर्ड रिपोर्टहरू', 'docx', 'overview')
        .mimeType
    ).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    expect(
      toReportFile(buffer, 'ड्यासबोर्ड', 'docx', 'overview').filename
    ).toMatch(/^overview-\d{4}-\d{2}-\d{2}\.docx$/);
  });
});
