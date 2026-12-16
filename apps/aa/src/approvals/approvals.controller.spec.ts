import { ApprovalsController } from './approvals.controller';
import { ApprovalsService } from './approvals.service';

describe('ApprovalsController', () => {
  const service = {
    list: jest.fn().mockResolvedValue('listed'),
    get: jest.fn().mockResolvedValue('got'),
    approve: jest.fn().mockResolvedValue('approved'),
    reject: jest.fn().mockResolvedValue('rejected'),
  };
  const controller = new ApprovalsController(
    service as unknown as ApprovalsService
  );
  const payload = { uuid: 'req-1', user: { id: 2 }, appId: 'p1' } as any;

  it.each([
    ['list', 'listed'],
    ['get', 'got'],
    ['approve', 'approved'],
    ['reject', 'rejected'],
  ])('%s hands the payload to the service unchanged', async (method, result) => {
    await expect((controller as any)[method](payload)).resolves.toBe(result);
    expect((service as any)[method]).toHaveBeenCalledWith(payload);
  });
});
