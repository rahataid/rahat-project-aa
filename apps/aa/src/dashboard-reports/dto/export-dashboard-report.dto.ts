import { ApiProperty } from '@nestjs/swagger';
import {
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsObject,
  IsOptional,
  IsString,
} from 'class-validator';
import { ReportFormat } from '../report.config';
import { ReportLocale } from '../report-labels';

/** Payload for listing the dashboard reports available to a project. */
export class ListDashboardReportsDto {
  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  appId?: string;
}

/**
 * Payload for the dashboard report file export message pattern. The backend is
 * the source of truth: it derives the rows from the project's stats, so the
 * caller only supplies the reports it wants and the file format.
 */
export class ExportDashboardReportDto {
  /**
   * Several reports are written into one file, in the order supplied here.
   * `reportId` is still accepted for older callers that export a single report.
   */
  @ApiProperty({
    type: [String],
    required: false,
    description: 'Ids of the dashboard reports to include in the file',
  })
  @IsOptional()
  @IsArray()
  @ArrayNotEmpty()
  @IsString({ each: true })
  reportIds?: string[];

  @ApiProperty({ required: false, description: 'Legacy single report id' })
  @IsOptional()
  @IsString()
  reportId?: string;

  @ApiProperty({
    enum: ['xlsx', 'pdf', 'docx'],
    description: 'Download file format',
  })
  @IsIn(['xlsx', 'pdf', 'docx'])
  format: ReportFormat;

  @ApiProperty({
    required: false,
    enum: ['en', 'ne'],
    default: 'en',
    description: 'Language used for every label inside the generated file',
  })
  @IsOptional()
  @IsIn(['en', 'ne'])
  locale?: ReportLocale;

  @ApiProperty({
    required: false,
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      'English source text -> translated text, from the UI message files',
  })
  @IsOptional()
  @IsObject()
  translations?: Record<string, string>;

  @ApiProperty({ required: false })
  @IsOptional()
  @IsString()
  appId?: string;
}
