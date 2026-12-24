import { SettingsService } from '@rumsan/settings';
import {
  APPROVAL_SUBJECT,
  APPROVE_ACTION,
  effectiveLayerCount,
  readApprovalFlowSettings,
} from './approval-settings';

const settingsReturning = (value: unknown) =>
  ({
    getPublic: jest.fn().mockResolvedValue({ value }),
  } as unknown as SettingsService);

const layer = (label: string, notifyEmails: string[] = []) => ({
  label,
  role: `${label} role`,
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
        layers: [{ label: 'Program review', role: 'Program Reviewer' }],
      })
    );

    expect(s.layers[0].notifyEmails).toEqual([]);
  });

  it('keeps the layer role', async () => {
    const s = await readApprovalFlowSettings(
      settingsReturning({
        enabledFor: { DISBURSEMENT: true },
        layers: [{ label: 'A', role: 'Program Reviewer' }],
      })
    );

    expect(s.layers[0].role).toBe('Program Reviewer');
  });

  it('rejects a layer with no role', async () => {
    await expect(
      readApprovalFlowSettings(
        settingsReturning({ enabledFor: {}, layers: [{ label: 'A' }] })
      )
    ).rejects.toMatchObject({
      error: expect.objectContaining({
        code: 'APPROVAL_ERR_INVALID_SETTINGS',
        params: { reason: 'layer 1 has no role' },
      }),
    });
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

  it('uses one approve permission for every layer', () => {
    expect(APPROVE_ACTION).toBe('approve');
  });

  it('maps each item type to its permission subject', () => {
    expect(APPROVAL_SUBJECT.PAYOUT).toBe('Payout');
    expect(APPROVAL_SUBJECT.DISBURSEMENT).toBe('Fund Management');
  });
});
