import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { SettingsService } from '@rumsan/settings';
import { StatsService } from '../stats';
import {
  ExportDashboardReportDto,
  ListDashboardReportsDto,
} from './dto/export-dashboard-report.dto';
import {
  DASHBOARD_REPORT_DEFINITIONS,
  DashboardReportCatalog,
  ReportDefinition,
} from './report.config';
import {
  buildDocxDocument,
  buildExcelDocument,
  buildPdfDocument,
  collectReportLabels,
  DashboardStats,
  localizeTables,
  ReportDocument,
  reportHasData,
  ReportFile,
  REPORT_FILE_LABELS,
  ReportSection,
  toReportFile,
} from './report-file.builder';
import {
  normalizeLocale,
  normalizeTranslations,
  reportText,
} from './report-labels';
import { buildReportTables } from './report-tables';

type ReportContext = {
  definitions: ReportDefinition[];
  stats: DashboardStats;
  projectName: string;
};

@Injectable()
export class DashboardReportsService {
  private readonly logger = new Logger(DashboardReportsService.name);

  constructor(
    private readonly settingsService: SettingsService,
    private readonly statsService: StatsService
  ) {}

  /**
   * Backend source of truth for the download dialog: derive the available
   * reports from the enabled dashboard tabs, project info and live stats.
   */
  async listReports(
    payload: ListDashboardReportsDto
  ): Promise<DashboardReportCatalog> {
    const context = await this.loadReportContext(payload?.appId);
    const labels = new Set(REPORT_FILE_LABELS);

    // The UI translates these strings with its own message files and sends the
    // pairs back with the export request. DB-sourced values are included here.
    context.definitions.forEach((definition) => {
      buildReportTables(definition, context.stats, {
        projectId: payload?.appId,
      })
        .flatMap((table) => collectReportLabels([table]))
        .forEach((label) => labels.add(label));
    });

    return {
      reports: context.definitions.map((definition) => ({
        id: definition.id,
        title: definition.title,
        formats: definition.formats,
      })),
      labels: [...labels],
    };
  }

  async exportFile(payload: ExportDashboardReportDto): Promise<ReportFile> {
    const { format, appId } = payload;
    // `reportId` is kept for callers that predate multi-select.
    const requestedIds = payload.reportIds?.length
      ? payload.reportIds
      : payload.reportId
      ? [payload.reportId]
      : [];

    if (format !== 'xlsx' && format !== 'pdf' && format !== 'docx') {
      throw new RpcException({
        message: `Unsupported dashboard report format '${format}'`,
        code: 'DASHBOARD_REPORT_FORMAT_NOT_SUPPORTED',
        params: { format },
      });
    }
    if (!requestedIds.length) {
      throw new RpcException({
        message: 'At least one dashboard report must be selected',
        code: 'DASHBOARD_REPORT_NO_REPORTS',
      });
    }

    const locale = normalizeLocale(payload.locale);
    const translations = normalizeTranslations(payload.translations);
    const context = await this.loadReportContext(appId);
    const sections: ReportSection[] = [];
    let rowCount = 0;
    const seen = new Set<string>();

    for (const reportId of requestedIds) {
      // Repeated ids would duplicate a tab's rows in the combined file.
      if (seen.has(reportId)) continue;
      seen.add(reportId);

      const definition = context.definitions.find(
        (candidate) => candidate.id === reportId
      );

      if (!definition) {
        throw new RpcException({
          message: `Report '${reportId}' is not available for this project`,
          code: 'DASHBOARD_REPORT_NOT_AVAILABLE',
          params: { reportId },
        });
      }
      if (!definition.formats.includes(format)) {
        throw new RpcException({
          message: `Report '${reportId}' cannot be exported as '${format}'`,
          code: 'DASHBOARD_REPORT_FORMAT_NOT_SUPPORTED',
          params: { reportId, format },
        });
      }

      const tables = localizeTables(
        buildReportTables(definition, context.stats, { projectId: appId }),
        locale,
        translations
      );
      const rows = tables.reduce(
        (total, table) => total + table.rows.length,
        0
      );
      // With several tabs selected, one empty tab must not block the others.
      if (!rows) {
        if (requestedIds.length === 1) {
          throw new RpcException({
            message: 'No data is currently shown for this report',
            code: 'DASHBOARD_REPORT_NO_DATA',
            params: { reportId },
          });
        }
        continue;
      }

      rowCount += rows;
      sections.push({
        title: reportText(definition.title, locale, translations),
        tables,
      });
    }

    if (!sections.length) {
      throw new RpcException({
        message: 'No data is currently shown for the selected reports',
        code: 'DASHBOARD_REPORT_NO_DATA',
        params: { reportIds: requestedIds },
      });
    }

    // A single report keeps the original file layout: no extra section title.
    const document: ReportDocument =
      sections.length === 1 && !payload.reportIds?.length
        ? {
            title: sections[0].title ?? '',
            projectName: context.projectName,
            sections: [{ tables: sections[0].tables }],
            translations,
          }
        : {
            title: reportText('Dashboard Reports', locale, translations),
            projectName: context.projectName,
            sections,
            translations,
          };

    this.logger.log(
      `Generating ${format.toUpperCase()} dashboard report for [${requestedIds.join(
        ', '
      )}] with ${rowCount} rows across ${
        document.sections.length
      } section(s) (${context.projectName}, ${locale})`
    );

    const buffer =
      format === 'xlsx'
        ? buildExcelDocument(document, locale)
        : format === 'docx'
        ? await buildDocxDocument(document, locale)
        : await buildPdfDocument(document, locale);

    return toReportFile(buffer, document.title, format, requestedIds.join('-'));
  }

  /** Load everything needed to decide which reports are available. */
  private async loadReportContext(appId?: string): Promise<ReportContext> {
    const [enabledTabs, projectInfo] = await Promise.all([
      this.getEnabledTabs(),
      this.getProjectInfo(),
    ]);
    const stats = await this.loadStats(appId, projectInfo);

    const definitions = stats
      ? DASHBOARD_REPORT_DEFINITIONS.filter(
          (definition) =>
            this.isReportAvailable(definition, enabledTabs, projectInfo) &&
            reportHasData(definition, stats, { projectId: appId })
        )
      : [];

    return {
      definitions,
      stats: stats ?? { benefStats: [], triggeersStats: [], tokenStats: {} },
      projectName: this.projectName(projectInfo),
    };
  }

  private async loadStats(
    appId?: string,
    projectInfo: Record<string, any> = {}
  ): Promise<DashboardStats | undefined> {
    try {
      const routedAppId = (appId || process.env.PROJECT_ID) as Parameters<
        StatsService['findAll']
      >[0]['appId'];
      const [stats, activities] = await Promise.all([
        this.statsService.findAll({ appId: routedAppId }),
        // Same appId / active-year / river-basin filters the Activity Overview
        // tab applies, so the download always matches what the tab shows.
        this.statsService.getActivities({
          appId: routedAppId,
          activeYear: String(
            projectInfo.ACTIVE_YEAR ?? projectInfo.active_year ?? ''
          ),
          riverBasin: String(
            projectInfo.RIVER_BASIN ?? projectInfo.river_basin ?? ''
          ),
        }),
      ]);
      return { ...(stats as DashboardStats), activities };
    } catch (error) {
      this.logger.warn(
        `Could not load dashboard statistics: ${(error as Error)?.message}`
      );
      return undefined;
    }
  }

  private projectName(projectInfo: Record<string, any>): string {
    return (
      String(
        projectInfo?.PROJECT_NAME ??
          projectInfo?.project_name ??
          projectInfo?.NAME ??
          projectInfo?.name ??
          ''
      ) || 'AA Project'
    );
  }

  private async getEnabledTabs(): Promise<string[]> {
    try {
      const setting = await this.settingsService.getPublic(
        'DASHBOARD_TAB_CONFIG'
      );
      const tabs = (setting?.value as any)?.tabs;
      if (!Array.isArray(tabs)) return [];
      return tabs
        .map((tab: any) => tab?.value)
        .filter((value: unknown): value is string => typeof value === 'string');
    } catch (error) {
      this.logger.warn(
        `Could not load DASHBOARD_TAB_CONFIG: ${(error as Error)?.message}`
      );
      return [];
    }
  }

  private async getProjectInfo(): Promise<Record<string, any>> {
    try {
      const setting = await this.settingsService.getPublic('PROJECTINFO');
      return (setting?.value ?? {}) as Record<string, any>;
    } catch (error) {
      this.logger.warn(
        `Could not load PROJECTINFO: ${(error as Error)?.message}`
      );
      return {};
    }
  }

  private isReportAvailable(
    definition: ReportDefinition,
    enabledTabs: string[],
    projectInfo: Record<string, any>
  ): boolean {
    if (definition.requiresFlood2026) {
      const type = String(
        projectInfo.PROJECT_TYPE ?? projectInfo.project_type ?? ''
      ).toUpperCase();
      const year = String(
        projectInfo.ACTIVE_YEAR ?? projectInfo.active_year ?? ''
      ).trim();
      if (type !== 'FLOOD' || year !== '2026') return false;
    }

    if (!definition.configKey) return true;
    return enabledTabs.includes(definition.configKey);
  }
}
