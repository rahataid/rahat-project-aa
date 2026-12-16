import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SettingsService } from '@rumsan/settings';
import { PrismaService } from '@rumsan/prisma';
import { Prisma, SettingDataType } from '@prisma/client';
import {
  lowerCaseObjectKeys,
  normalizeRequiredFields,
  parseValueForPrisma,
} from '../utils/utility';
import { getVersionFromPackageJson } from '../utils/version.helper';
import { sanitizeSettingValue } from './settings-sanitizer';
import { UpdateSettingsPayloadDto } from './dto/update-settings-payload.dto';
import { UpdateSettingsByNameDto } from './dto/update-settings-by-name.dto';
import { EVENTS } from '../constants';
import { APPROVAL_FLOW_SETTINGS } from '../approvals/approval-settings';

@Injectable()
export class AppService {
  private readonly logger = new Logger(AppService.name);

  constructor(
    private readonly settingService: SettingsService,
    private readonly prisma: PrismaService,
    private readonly eventEmitter: EventEmitter2
  ) {
    this.refreshSettings();
  }

  getData(): { message: string } {
    return { message: 'Hello API' };
  }

  // Returns the current app version and runtime environment.
  async getVersion(): Promise<{
    version: string;
    env: string | null;
    projectId?: string;
  }> {
    const version = await getVersionFromPackageJson();
    return {
      version,
      env: process.env.NODE_ENV || null,
      projectId: process.env.PROJECT_ID,
    };
  }

  async addSettings(dto: any) {
    const created = await this.settingService.create(dto);
    this.announceApprovalSettingsChange([dto?.name]);
    return created;
  }

  private announceApprovalSettingsChange(names: string[]) {
    if (
      names.some(
        (name) => String(name ?? '').toUpperCase() === APPROVAL_FLOW_SETTINGS
      )
    ) {
      this.eventEmitter.emit(EVENTS.APPROVAL.SETTINGS_CHANGED);
    }
  }

  async listSettings() {
    const res = await this.settingService.listAll();
    // Only expose non-private settings: isPrivate:true rows must never reach the client
    const publicSettings = res.filter((setting: any) => !setting.isPrivate);
    const sanitized = publicSettings.map((setting: any) => ({
      ...setting,
      value: sanitizeSettingValue(setting.name, setting.value),
    }));
    return lowerCaseObjectKeys(sanitized);
  }
  async getSettings(dto: any) {
    const { name } = dto;
    const res = await this.settingService.getPublic(name);

    return lowerCaseObjectKeys(res);
  }

  // this function used to update setting with project setup, it will create new setting if not exist, and update if exist
  async updateSettingsBulk(dto: UpdateSettingsPayloadDto) {
    const { projectId, settings } = dto;

    const upserted = [];

    for (const setting of settings) {
      const name = setting.name.toUpperCase();
      const value = parseValueForPrisma(setting) as Prisma.InputJsonValue;
      const result = await this.prisma.setting.upsert({
        where: { name },
        update: {
          value,
          dataType: setting.dataType,
          requiredFields: normalizeRequiredFields(setting.requiredFields),
          isReadOnly: Boolean(setting.isReadOnly),
          isPrivate: Boolean(setting.isPrivate),
        },
        create: {
          name,
          value,
          dataType: setting.dataType,
          requiredFields: normalizeRequiredFields(setting.requiredFields),
          isReadOnly: Boolean(setting.isReadOnly),
          isPrivate: Boolean(setting.isPrivate),
        },
      });
      upserted.push(result.name);
    }

    await this.refreshSettings();
    this.announceApprovalSettingsChange(upserted);

    return { projectId, upserted };
  }

  // updates settings by name; creates the setting (with default flags) if it doesn't exist yet
  // (e.g. seed was never run), otherwise skips any existing setting that is read-only or private
  async updateSettingsByName(dto: UpdateSettingsByNameDto) {
    const { settings } = dto;
    this.logger.log(
      `updateSettingsByName: received ${settings.length} setting(s) to update`
    );

    const updated = [];
    const skipped = [];

    for (const setting of settings) {
      const name = setting.name.toUpperCase();
      const value = setting.value as Prisma.InputJsonValue;
      const existing = await this.prisma.setting.findUnique({
        where: { name },
      });

      if (existing && (existing.isReadOnly || existing.isPrivate)) {
        this.logger.warn(
          `updateSettingsByName: skipping '${name}' (${
            existing.isReadOnly ? 'read-only' : 'private'
          })`
        );
        skipped.push(name);
        continue;
      }

      if (!existing && !setting.dataType) {
        this.logger.warn(
          `updateSettingsByName: skipping '${name}' (dataType required to create a new setting)`
        );
        skipped.push(name);
        continue;
      }

      await this.prisma.setting.upsert({
        where: { name },
        update: { value },
        create: {
          name,
          value,
          dataType: setting.dataType as SettingDataType,
          requiredFields: [],
          isReadOnly: false,
          isPrivate: false,
        },
      });
      this.logger.log(`updateSettingsByName: upserted '${name}'`);
      updated.push(name);
    }

    await this.refreshSettings();
    this.announceApprovalSettingsChange(updated);
    this.logger.log(
      `updateSettingsByName: done. updated=${updated.length} skipped=${skipped.length}`
    );

    return { updated, skipped };
  }

  async refreshSettings() {
    const d = await this.settingService.listPublic();
    require('./settings.config').setSettings(d);
  }

  static generateMessagePattern(patternPrefix: string) {
    const settings =
      require('./settings.config').getSettings('PROJECT_SETTINGS');
    return { cmd: patternPrefix, uuid: settings.UUID || '' };
  }

  async resetAll() {
    return 'ok';
  }

  //TODO: optimize for multiple dynamic settings
  async setupProjectSettings(payload: any) {
    const settings = [];

    // Process contracts
    if (payload.CONTRACTS) {
      settings.push({
        name: 'CONTRACTS',
        value: payload.CONTRACTS,
        dataType: 'OBJECT',
        requiredFields: [],
        isReadOnly: false,
        isPrivate: false,
      });
    }

    // Process chainSettings
    if (payload.CHAIN_SETTINGS) {
      settings.push({
        name: 'CHAIN_SETTINGS',
        value: payload.CHAIN_SETTINGS,
        dataType: 'OBJECT',
        requiredFields: [],
        isReadOnly: false,
        isPrivate: false,
      });
    }

    // Process subgraphUrl
    if (payload.SUBGRAPH_URL) {
      settings.push({
        name: 'SUBGRAPH_URL',
        value: payload.SUBGRAPH_URL,
        dataType: 'OBJECT',
        requiredFields: [],
        isReadOnly: false,
        isPrivate: false,
      });
    }

    if (payload.DEPLOYER_PRIVATE_KEY) {
      settings.push({
        name: 'DEPLOYER_PRIVATE_KEY',
        value: payload.DEPLOYER_PRIVATE_KEY,
        dataType: 'STRING',
        requiredFields: [],
        isReadOnly: false,
        isPrivate: false,
      });
    }

    if (payload.ADMIN) {
      settings.push({
        name: 'ADMIN',
        value: payload.ADMIN,
        dataType: 'OBJECT',
        requiredFields: [],
        isReadOnly: false,
        isPrivate: false,
      });
    }

    await this.settingService.bulkCreate(settings);
    return { message: 'Project Setup Successfully' };
  }
}
