import { RpcException } from '@nestjs/microservices';
import { ApprovalEntityType } from '@prisma/client';
import { SettingsService } from '@rumsan/settings';
import { isEmail } from 'class-validator';
import { SUBJECTS } from '../common/ability.constants';

export const APPROVAL_FLOW_SETTINGS = 'APPROVAL_FLOW_SETTINGS';

export interface ApprovalLayer {
  label: string;
  role: string;
  notifyEmails: string[];
}

export interface ApprovalFlowSettings {
  enabledFor: Partial<Record<ApprovalEntityType, boolean>>;
  layers: ApprovalLayer[];
}

export const APPROVAL_SUBJECT: Record<ApprovalEntityType, string> = {
  PAYOUT: SUBJECTS.PAYOUT,
  DISBURSEMENT: SUBJECTS.FUND_MANAGEMENT,
};

export const APPROVE_ACTION = 'approve';

export const effectiveLayerCount = (
  settings: ApprovalFlowSettings,
  entityType: ApprovalEntityType
): number =>
  settings.enabledFor[entityType] === true ? settings.layers.length : 0;

const invalid = (reason: string): never => {
  throw new RpcException({
    message: `Approval flow settings are invalid: ${reason}`,
    code: 'APPROVAL_ERR_INVALID_SETTINGS',
    params: { reason },
  });
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parseLayer = (raw: unknown, index: number): ApprovalLayer => {
  if (!isPlainObject(raw)) return invalid(`layer ${index + 1} is not an object`);
  const { label, role, notifyEmails = [] } = raw;
  if (typeof label !== 'string' || !label.trim()) {
    return invalid(`layer ${index + 1} has no label`);
  }
  if (typeof role !== 'string' || !role.trim()) {
    return invalid(`layer ${index + 1} has no role`);
  }
  if (!Array.isArray(notifyEmails)) {
    return invalid(`layer ${index + 1} notifyEmails is not a list`);
  }
  const bad = notifyEmails.find(
    (email) => typeof email !== 'string' || !isEmail(email)
  );
  if (bad !== undefined) {
    return invalid(`layer ${index + 1} has an invalid email: ${bad}`);
  }
  return { label, role, notifyEmails: notifyEmails as string[] };
};

export const parseApprovalFlowSettings = (
  value: unknown
): ApprovalFlowSettings => {
  if (!isPlainObject(value)) return invalid('value is not an object');
  const { enabledFor = {}, layers = [] } = value;
  if (!isPlainObject(enabledFor)) return invalid('enabledFor is not an object');
  if (!Array.isArray(layers)) return invalid('layers is not a list');
  return {
    enabledFor: {
      PAYOUT: enabledFor.PAYOUT === true,
      DISBURSEMENT: enabledFor.DISBURSEMENT === true,
    },
    layers: layers.map(parseLayer),
  };
};

export const readApprovalFlowSettings = async (
  settingsService: SettingsService
): Promise<ApprovalFlowSettings> => {
  let setting: { value: unknown };
  try {
    setting = await settingsService.getPublic(APPROVAL_FLOW_SETTINGS);
  } catch (error) {
    if (/not found/i.test((error as Error)?.message ?? '')) {
      return { enabledFor: {}, layers: [] };
    }
    throw error;
  }
  return parseApprovalFlowSettings(setting?.value);
};
