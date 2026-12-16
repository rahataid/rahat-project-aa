import { ClientProxy } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { ApprovalAbilityService } from './approval-ability.service';

describe('ApprovalAbilityService', () => {
  const build = (send: jest.Mock) =>
    new ApprovalAbilityService({ send } as unknown as ClientProxy);

  it('sends the core ability check', async () => {
    const send = jest.fn().mockReturnValue(of({ allowed: true }));

    const allowed = await build(send).can({
      userId: 7,
      appId: 'p1',
      action: 'approve_level_2',
      subject: 'Payout',
    });

    expect(allowed).toBe(true);
    expect(send).toHaveBeenCalledWith(
      { cmd: 'auth.check_ability' },
      { userId: 7, projectId: 'p1', action: 'approve_level_2', subject: 'Payout' }
    );
  });

  it('treats allowed: false as not allowed', async () => {
    const send = jest.fn().mockReturnValue(of({ allowed: false }));

    await expect(
      build(send).can({ userId: 7, appId: 'p1', action: 'read', subject: 'Payout' })
    ).resolves.toBe(false);
  });

  it('treats a thrown deny as not allowed', async () => {
    const send = jest
      .fn()
      .mockReturnValue(throwError(() => new Error('Access denied')));

    await expect(
      build(send).can({ userId: 7, appId: 'p1', action: 'read', subject: 'Payout' })
    ).resolves.toBe(false);
  });

  it('assertCanSign checks the layer permission on the item subject', async () => {
    const send = jest.fn().mockReturnValue(of({ allowed: true }));

    await build(send).assertCanSign({
      userId: 7,
      appId: 'p1',
      level: 3,
      entityType: 'DISBURSEMENT',
    });

    expect(send).toHaveBeenCalledWith(expect.anything(), {
      userId: 7,
      projectId: 'p1',
      action: 'approve_level_3',
      subject: 'Fund Management',
    });
  });

  it('assertCanSign rejects without the layer permission', async () => {
    const send = jest.fn().mockReturnValue(of({ allowed: false }));

    await expect(
      build(send).assertCanSign({
        userId: 7,
        appId: 'p1',
        level: 2,
        entityType: 'PAYOUT',
      })
    ).rejects.toMatchObject({
      error: expect.objectContaining({
        code: 'APPROVAL_ERR_NOT_AUTHORIZED',
        params: { level: 2, permission: 'approve_level_2' },
      }),
    });
  });
});
