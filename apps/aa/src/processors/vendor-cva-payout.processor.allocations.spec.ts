import { VendorOfflinePayoutProcessor } from './vendor-cva-payout.processor';

describe('VendorOfflinePayoutProcessor saved amounts', () => {
  let prisma: any;
  let otp: any;
  let processor: VendorOfflinePayoutProcessor;

  const member = (uuid: string, phone = `phone-${uuid}`) => ({
    beneficiaryId: uuid,
    beneficiary: { uuid, walletAddress: `0x${uuid}`, extras: { phone } },
  });

  const reservation = (allocations: unknown, members = ['a', 'b']) => ({
    uuid: 'gt-1',
    numberOfTokens: 100,
    allocations,
    payout: { uuid: 'payout-1', payoutProcessorId: 'vendor-1' },
    beneficiaryGroup: { beneficiaries: members.map((m) => member(m)) },
  });

  const use = (token: unknown) =>
    prisma.beneficiaryGroupTokens.findFirst.mockResolvedValue(token);

  const job = (amount = '100') =>
    ({
      data: {
        beneficiaryGroupUuid: 'group-1',
        beneficiaryGroupTokenUuid: 'gt-1',
        amount,
      },
    } as any);

  const redeemed = () =>
    prisma.beneficiaryRedeem.createMany.mock.calls[0][0].data.map((r: any) => [
      r.beneficiaryWalletAddress,
      r.amount,
    ]);

  const sent = () =>
    otp.sendBulkOtp.mock.calls[0][0].map((r: any) => [r.phoneNumber, r.amount]);

  const created = () =>
    prisma.beneficiaryRedeem.create.mock.calls.map(([{ data }]: any) => [
      data.beneficiaryWalletAddress,
      data.amount,
    ]);

  beforeEach(() => {
    prisma = {
      beneficiaryGroupTokens: { findFirst: jest.fn() },
      beneficiaryRedeem: {
        createMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      vendor: { findUnique: jest.fn().mockResolvedValue({ uuid: 'vendor-1' }) },
      otp: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        create: jest.fn(async ({ data }) => data),
      },
    };
    otp = {
      sendBulkOtp: jest.fn(async (requests) => ({
        success: true,
        results: requests.map((r: any) => ({
          phoneNumber: r.phoneNumber,
          success: true,
          otp: '1234',
        })),
      })),
    };
    processor = new VendorOfflinePayoutProcessor(otp, prisma, {
      isBlocked: jest.fn().mockResolvedValue(false),
    } as any);
  });

  describe('with saved amounts', () => {
    it('creates online redeems with each saved amount', async () => {
      use(reservation({ a: 70, b: 30 }));

      await processor.processVendorOnlinePayout(job());

      expect(redeemed()).toEqual([
        ['0xa', 70],
        ['0xb', 30],
      ]);
    });

    it('sends each saved amount in the offline OTP and redeem', async () => {
      use(reservation({ a: 70, b: 30 }));

      await processor.processVendorOfflinePayout(job());

      expect(sent()).toEqual([
        ['phone-a', '70'],
        ['phone-b', '30'],
      ]);
      expect(created()).toEqual([
        ['0xa', 70],
        ['0xb', 30],
      ]);
      expect(
        prisma.otp.create.mock.calls.map(([{ data }]: any) => data.amount)
      ).toEqual([70, 30]);
    });

    it.each(['processVendorOnlinePayout', 'processVendorOfflinePayout'])(
      '%s: a job total that disagrees writes and sends nothing',
      async (method) => {
        use(reservation({ a: 70, b: 30 }));

        await expect((processor as any)[method](job('90'))).rejects.toThrow(
          'does not match the saved amounts'
        );

        expect(prisma.beneficiaryRedeem.createMany).not.toHaveBeenCalled();
        expect(prisma.beneficiaryRedeem.create).not.toHaveBeenCalled();
        expect(prisma.otp.create).not.toHaveBeenCalled();
        expect(otp.sendBulkOtp).not.toHaveBeenCalled();
      }
    );

    it('gives a member who joined later no online redeem', async () => {
      use(reservation({ a: 70, b: 30 }, ['c', 'a', 'b']));

      await processor.processVendorOnlinePayout(job());

      expect(redeemed()).toEqual([
        ['0xa', 70],
        ['0xb', 30],
      ]);
    });

    it('gives a later joiner no OTP or redeem, even on a shared phone', async () => {
      const token = reservation({ a: 70, b: 30 });
      token.beneficiaryGroup.beneficiaries.unshift(member('c', 'phone-a'));
      use(token);

      await processor.processVendorOfflinePayout(job());

      expect(sent()).toEqual([
        ['phone-a', '70'],
        ['phone-b', '30'],
      ]);
      expect(created()).toEqual([
        ['0xa', 70],
        ['0xb', 30],
      ]);
    });

    it('pays only remaining members their own amount when someone left', async () => {
      use(reservation({ a: 70, b: 30 }, ['a']));

      await processor.processVendorOnlinePayout(job());

      expect(redeemed()).toEqual([['0xa', 70]]);
    });
  });

  describe('without saved amounts', () => {
    it('divides the job amount equally for online redeems', async () => {
      use(reservation(null, ['a', 'b', 'c']));

      await processor.processVendorOnlinePayout(job('100'));

      expect(redeemed()).toEqual([
        ['0xa', 100 / 3],
        ['0xb', 100 / 3],
        ['0xc', 100 / 3],
      ]);
    });

    it('divides the job amount, not the reservation total, and truncates for OTPs', async () => {
      use(reservation(null, ['a', 'b', 'c']));

      await processor.processVendorOfflinePayout(job('50'));

      expect(sent()).toEqual([
        ['phone-a', '16'],
        ['phone-b', '16'],
        ['phone-c', '16'],
      ]);
      expect(created()).toEqual([
        ['0xa', 16],
        ['0xb', 16],
        ['0xc', 16],
      ]);
    });
  });
});
