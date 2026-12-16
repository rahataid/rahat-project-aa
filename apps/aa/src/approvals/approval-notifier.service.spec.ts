import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { ApprovalRequest } from '@prisma/client';
import { CommsService } from '../comms/comms.service';
import { ApprovalNotifier } from './approval-notifier.service';

const request = (overrides: Partial<ApprovalRequest> = {}) =>
  ({
    uuid: 'req-1',
    entityType: 'DISBURSEMENT',
    entityUuid: 'res-1',
    requestedByName: 'Asha',
    requestedByEmail: 'asha@example.org',
    ...overrides,
  } as ApprovalRequest);

describe('ApprovalNotifier', () => {
  let create: jest.Mock;
  let comms: CommsService;
  let notifier: ApprovalNotifier;

  beforeEach(() => {
    create = jest.fn().mockResolvedValue({});
    comms = {
      getEmailTransportId: jest.fn().mockResolvedValue('email-transport'),
      broadcast: { create },
    } as unknown as CommsService;
    notifier = new ApprovalNotifier(comms);
  });

  afterEach(() => jest.restoreAllMocks());

  it("emails the layer's addresses with the layer label in the subject", async () => {
    await notifier.notifyLayer(request(), 2, {
      label: 'Finance review',
      role: 'Reviewer',
      notifyEmails: ['finance@example.org', 'cfo@example.org'],
    });

    expect(create).toHaveBeenCalledTimes(1);
    const sent = create.mock.calls[0][0];
    expect(sent.transport).toBe('email-transport');
    expect(sent.addresses).toEqual(['finance@example.org', 'cfo@example.org']);
    expect(sent.message.meta.subject).toContain('Finance review');
    expect(sent.message.content).toContain('res-1');
    expect(sent.message.content).toContain('Asha');
  });

  it('skips when a layer has no emails', async () => {
    await notifier.notifyLayer(request(), 1, {
      label: 'Program review',
      role: 'Reviewer',
      notifyEmails: [],
    });

    expect(create).not.toHaveBeenCalled();
    expect(comms.getEmailTransportId).not.toHaveBeenCalled();
  });

  it('escapes the layer label in the email body', async () => {
    await notifier.notifyLayer(request(), 1, {
      label: '<b>Review</b>',
      role: 'Reviewer',
      notifyEmails: ['po@example.org'],
    });

    expect(create.mock.calls[0][0].message.content).toContain(
      '&lt;b&gt;Review&lt;/b&gt;'
    );
  });

  it('includes the rejection reason for the requester', async () => {
    await notifier.notifyRequester(request(), 'REJECTED', 'Wrong group');

    const sent = create.mock.calls[0][0];
    expect(sent.addresses).toEqual(['asha@example.org']);
    expect(sent.message.meta.subject).toContain('rejected');
    expect(sent.message.content).toContain('Wrong group');
  });

  it('tells the requester an approved disbursement can now be disbursed', async () => {
    await notifier.notifyRequester(request(), 'APPROVED');
    await notifier.notifyRequester(request(), 'REJECTED', 'Wrong group');

    expect(create.mock.calls[0][0].message.content).toContain(
      'It can now be disbursed.'
    );
    expect(create.mock.calls[1][0].message.content).not.toContain(
      'It can now be disbursed.'
    );
  });

  it('skips the requester when there is no requester email', async () => {
    await notifier.notifyRequester(
      request({ requestedByEmail: null }),
      'APPROVED'
    );

    expect(create).not.toHaveBeenCalled();
  });

  it('sends no email for payout approvals yet', async () => {
    const payout = request({ entityType: 'PAYOUT', entityUuid: 'pay-1' });

    await notifier.notifyLayer(payout, 1, {
      label: 'Program review',
      role: 'Reviewer',
      notifyEmails: ['program@example.org'],
    });
    await notifier.notifyRequester(payout, 'APPROVED');

    expect(create).not.toHaveBeenCalled();
  });

  it('swallows comms errors and logs the request uuid', async () => {
    const errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    Object.defineProperty(comms, 'broadcast', {
      get: () => {
        throw new RpcException({ code: 'COMMS_CLIENT_NOT_AVAILABLE' });
      },
    });

    await expect(
      notifier.notifyLayer(request(), 1, {
        label: 'Program review',
        role: 'Reviewer',
        notifyEmails: ['po@example.org'],
      })
    ).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('req-1'));
  });
});
