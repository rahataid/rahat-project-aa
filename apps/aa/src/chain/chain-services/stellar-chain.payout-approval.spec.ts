import { StellarChainService } from './stellar-chain.service';

describe('StellarChainService payout approval', () => {
  const findMany = jest.fn();
  const send = jest.fn();
  const assertRunnable = jest.fn();
  let service: any;

  const token = (uuid: string, status: string, extras: any = null) => ({
    uuid,
    isDisbursed: true,
    payout: { uuid: `payout-${uuid}`, status, extras },
  });

  beforeEach(() => {
    jest.clearAllMocks();
    service = new (StellarChainService as any)(
      {}, {}, {}, {},
      { beneficiaryGroups: { findMany } },
      {},
      { send },
      {}, {}, {},
      { assertRunnable }
    );
  });

  describe('payout lookup by phone', () => {
    it('skips a payout rejected during approval', async () => {
      send.mockReturnValue({
        subscribe: (o: any) => {
          o.next({
            groupedBeneficiaries: [
              { beneficiaryGroupId: 'g', beneficiaryGroup: {} },
            ],
          });
          o.complete();
        },
      });
      findMany.mockResolvedValue([
        {
          uuid: 'g',
          tokensReserved: [
            token('t1', 'REJECTED', { rejectedBy: 'lead@example.com' }),
            token('t2', 'NOT_STARTED'),
          ],
        },
      ]);

      const payout = await service.getBeneficiaryPayoutTypeByPhone('+977');

      expect(payout.uuid).toBe('payout-t2');
    });
  });

  describe('sendOtp', () => {
    beforeEach(() => {
      jest
        .spyOn(service, 'getBeneficiaryPayoutTypeByPhone')
        .mockResolvedValue({ uuid: 'payout-1', type: 'VENDOR', mode: 'ONLINE' });
      jest.spyOn(service, 'sendOtpByPhone').mockResolvedValue({ id: 1 });
    });

    it('refuses a payout waiting for approval', async () => {
      assertRunnable.mockRejectedValue(
        Object.assign(new Error('waiting'), {
          code: 'PAYOUT_ERR_APPROVAL_PENDING',
        })
      );

      await expect(
        service.sendOtp({ phoneNumber: '+977', vendorUuid: 'v-1', amount: 5 })
      ).rejects.toMatchObject({ code: 'PAYOUT_ERR_APPROVAL_PENDING' });
      expect(service.sendOtpByPhone).not.toHaveBeenCalled();
    });

    it('sends the OTP for a payout cleared to run', async () => {
      assertRunnable.mockResolvedValue(undefined);

      await service.sendOtp({ phoneNumber: '+977', vendorUuid: 'v-1', amount: 5 });

      expect(assertRunnable).toHaveBeenCalledWith('PAYOUT', 'payout-1');
      expect(service.sendOtpByPhone).toHaveBeenCalled();
    });
  });
});
