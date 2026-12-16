import { SettingsService } from '@rumsan/settings';
import {
  APPROVAL_SUBJECT,
  approvalAction,
  effectiveLayerCount,
  readApprovalFlowSettings,
} from './approval-settings';

const settingsReturning = (value: unknown) =>
  ({
    getPublic: jest.fn().mockResolvedValue({ value }),
  } as unknown as SettingsService);

const layer = (label: string, notifyEmails: string[] = []) => ({
  label,
  notifyEmails,
});

describe('approval settings', () => {
  it('treats a missing setting as off', async () => {
    const settings = {
      getPublic: jest
        .fn()
        .mockRejectedValue(
          new Error("Public setting 'APPROVAL_FLOW_SETTINGS' not found")
        ),
    } as unknown as SettingsService;

    const s = await readApprovalFlowSettings(settings);

    expect(effectiveLayerCount(s, 'PAYOUT')).toBe(0);
    expect(effectiveLayerCount(s, 'DISBURSEMENT')).toBe(0);
  });

  it('rethrows errors other than a missing setting', async () => {
    const settings = {
      getPublic: jest.fn().mockRejectedValue(new Error('connection refused')),
    } as unknown as SettingsService;

    await expect(readApprovalFlowSettings(settings)).rejects.toThrow(
      'connection refused'
    );
  });

  it('counts layers only for enabled types', async () => {
    const s = await readApprovalFlowSettings(
      settingsReturning({
        enabledFor: { PAYOUT: true },
        layers: [layer('Program review'), layer('Finance review')],
      })
    );

    expect(effectiveLayerCount(s, 'PAYOUT')).toBe(2);
    expect(effectiveLayerCount(s, 'DISBURSEMENT')).toBe(0);
  });

  it('treats an enabled type with no layers as off', async () => {
    const s = await readApprovalFlowSettings(
      settingsReturning({ enabledFor: { DISBURSEMENT: true }, layers: [] })
    );

    expect(effectiveLayerCount(s, 'DISBURSEMENT')).toBe(0);
  });

  it('defaults missing notifyEmails to an empty list', async () => {
    const s = await readApprovalFlowSettings(
      settingsReturning({
        enabledFor: { DISBURSEMENT: true },
        layers: [{ label: 'Program review' }],
      })
    );

    expect(s.layers[0].notifyEmails).toEqual([]);
  });

  it.each([
    ['layers is not a list', { enabledFor: {}, layers: 'x' }],
    ['a label is empty', { enabledFor: {}, layers: [layer('')] }],
    ['an email is invalid', { enabledFor: {}, layers: [layer('A', ['nope'])] }],
    ['enabledFor is not an object', { enabledFor: 'yes', layers: [] }],
    ['the value is not an object', 'APPROVAL'],
  ])('rejects malformed settings when %s', async (_case, value) => {
    await expect(
      readApprovalFlowSettings(settingsReturning(value))
    ).rejects.toMatchObject({
      error: expect.objectContaining({ code: 'APPROVAL_ERR_INVALID_SETTINGS' }),
    });
  });

  it('builds the layer permission name', () => {
    expect(approvalAction(3)).toBe('approve_level_3');
  });

  it('maps each item type to its permission subject', () => {
    expect(APPROVAL_SUBJECT.PAYOUT).toBe('Payout');
    expect(APPROVAL_SUBJECT.DISBURSEMENT).toBe('Fund Management');
  });
});
