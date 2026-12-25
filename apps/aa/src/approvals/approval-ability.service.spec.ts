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
      action: 'approve',
      subject: 'Payout',
    });

    expect(allowed).toBe(true);
    expect(send).toHaveBeenCalledWith(
      { cmd: 'auth.check_ability' },
      { userId: 7, projectId: 'p1', action: 'approve', subject: 'Payout' }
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

  describe('who may sign a layer', () => {
    const layer = (role: string) => ({ label: 'Program review', role, notifyEmails: [] });
    const auth = ({
      allow = [],
      roles = [],
      rolesError = false,
    }: { allow?: string[]; roles?: string[]; rolesError?: boolean }) =>
      jest.fn((pattern: { cmd: string }, payload: Record<string, unknown>) => {
        if (pattern.cmd === 'auth.get_user_roles') {
          return rolesError
            ? throwError(() => new Error('auth service down'))
            : of({ roles });
        }
        return of({
          allowed: allow.includes(`${payload.action}:${payload.subject}`),
        });
      });
    const ask = (send: jest.Mock, role = 'Program Reviewer') =>
      build(send).isLayerApprover({
        userId: 7,
        appId: 'p1',
        entityType: 'DISBURSEMENT',
        layer: layer(role),
      });

    const asked = (send: jest.Mock) =>
      send.mock.calls.map(([pattern, payload]) =>
        pattern.cmd === 'auth.get_user_roles'
          ? 'roles'
          : `${payload.action}:${payload.subject}`
      );

    it('a layer approver is confirmed without asking for manage all', async () => {
      const send = auth({
        allow: ['approve:Fund Management'],
        roles: ['Program Reviewer'],
      });

      await expect(ask(send)).resolves.toBe(true);
      expect(asked(send)).toEqual(['approve:Fund Management', 'roles']);
    });

    it('someone without approve is turned away after one check', async () => {
      const send = auth({});

      await expect(ask(send)).resolves.toBe(false);
      expect(asked(send)).toEqual(['approve:Fund Management']);
    });

    it('admin without the layer role does not sign', async () => {
      // Shared-auth treats manage all as covering approve, so only the role stops them.
      const send = auth({
        allow: ['manage:all', 'approve:Fund Management'],
        roles: ['Admin'],
      });

      await expect(ask(send, 'Finance Reviewer')).resolves.toBe(false);
      expect(asked(send)).toEqual(['approve:Fund Management', 'roles']);
    });

    it('admin who also holds the layer role signs', async () => {
      const send = auth({
        allow: ['manage:all', 'approve:Fund Management'],
        roles: ['Admin', 'Finance Reviewer'],
      });

      await expect(ask(send, 'Finance Reviewer')).resolves.toBe(true);
    });

    it('approve plus the layer role signs', async () => {
      const send = auth({
        allow: ['approve:Fund Management'],
        roles: ['User', 'Program Reviewer'],
      });

      await expect(ask(send)).resolves.toBe(true);
      expect(send).toHaveBeenCalledWith(
        { cmd: 'auth.get_user_roles' },
        { userId: 7, projectId: 'p1' }
      );
    });

    it('approve without the role does not', async () => {
      const send = auth({
        allow: ['approve:Fund Management'],
        roles: ['Finance Reviewer'],
      });

      await expect(ask(send)).resolves.toBe(false);
    });

    it('the role without approve does not', async () => {
      const send = auth({ roles: ['Program Reviewer'] });

      await expect(ask(send)).resolves.toBe(false);
    });

    it('matches the layer role ignoring case and spaces', async () => {
      const send = auth({
        allow: ['approve:Fund Management'],
        roles: ['Program Reviewer'],
      });

      await expect(ask(send, ' program reviewer ')).resolves.toBe(true);
    });

    it('treats a failed role lookup as no roles', async () => {
      const send = auth({ allow: ['approve:Fund Management'], rolesError: true });

      await expect(build(send).rolesOf(7, 'p1')).resolves.toEqual([]);
      await expect(ask(send)).resolves.toBe(false);
    });

    it('assertCanSign passes a layer approver', async () => {
      const send = auth({
        allow: ['approve:Payout'],
        roles: ['Finance Reviewer'],
      });

      await expect(
        build(send).assertCanSign({
          userId: 7,
          appId: 'p1',
          level: 2,
          entityType: 'PAYOUT',
          layer: layer('Finance Reviewer'),
        })
      ).resolves.toBeUndefined();
    });

    it('assertCanSign rejects someone outside the layer role', async () => {
      const send = auth({ allow: ['approve:Payout'], roles: ['Program Reviewer'] });

      await expect(
        build(send).assertCanSign({
          userId: 7,
          appId: 'p1',
          level: 2,
          entityType: 'PAYOUT',
          layer: layer('Finance Reviewer'),
        })
      ).rejects.toMatchObject({
        error: expect.objectContaining({
          code: 'APPROVAL_ERR_NOT_AUTHORIZED',
          params: { level: 2, role: 'Finance Reviewer' },
        }),
      });
    });
  });
});
