import { VendorOfflinePayoutProcessor } from './vendor-cva-payout.processor';

describe('VendorOfflinePayoutProcessor approval gate', () => {
  let prisma: any;
  let approvals: any;
  let processor: VendorOfflinePayoutProcessor;

  const job = (data: Record<string, unknown>) =>
    ({
      data: {
        beneficiaryGroupUuid: 'group-1',
        beneficiaryGroupTokenUuid: 'gt-1',
        amount: '100',
        ...data,
      },
    } as any);

  beforeEach(() => {
    prisma = {
      beneficiaryGroupTokens: {
        findFirst: jest.fn().mockResolvedValue({
          uuid: 'gt-1',
          payout: { uuid: 'payout-1', payoutProcessorId: 'vendor-1' },
          beneficiaryGroup: {
            beneficiaries: [{ beneficiary: { walletAddress: '0xa' } }],
          },
        }),
      },
      beneficiaryRedeem: { createMany: jest.fn().mockResolvedValue({}) },
    };
    approvals = { isBlocked: jest.fn().mockResolvedValue(false) };
    processor = new VendorOfflinePayoutProcessor(
      {} as any,
      prisma,
      approvals
    );
  });

  it('creates no redeems for an online payout waiting for approval', async () => {
    approvals.isBlocked.mockResolvedValue(true);

    await processor.processVendorOnlinePayout(job({}));

    expect(prisma.beneficiaryRedeem.createMany).not.toHaveBeenCalled();
  });

  it('creates redeems for an online payout cleared to run', async () => {
    await processor.processVendorOnlinePayout(job({}));

    expect(approvals.isBlocked).toHaveBeenCalledWith('PAYOUT', 'payout-1');
    expect(prisma.beneficiaryRedeem.createMany).toHaveBeenCalled();
  });

  it('sends no OTPs for an offline payout waiting for approval', async () => {
    approvals.isBlocked.mockResolvedValue(true);
    const sendOtps = jest
      .spyOn(processor as any, 'sendOtpToGroupDirect')
      .mockResolvedValue({});

    await processor.processVendorOfflinePayout(job({}));

    expect(sendOtps).not.toHaveBeenCalled();
  });

  it('sends OTPs for an offline payout cleared to run', async () => {
    const sendOtps = jest
      .spyOn(processor as any, 'sendOtpToGroupDirect')
      .mockResolvedValue({});

    await processor.processVendorOfflinePayout(job({}));

    expect(sendOtps).toHaveBeenCalled();
  });
});
