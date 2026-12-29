import { BeneficiaryService } from './beneficiary.service';

// suggestAllocation only touches prisma and settings, so run it against a stub.
const suggest = async (
  opts: {
    setting?: unknown;
    settingError?: Error;
    group?: unknown;
    total?: number;
  } = {}
) => {
  const ctx = {
    logger: { warn: jest.fn() },
    prisma: {
      beneficiaryGroups: {
        findUnique: jest.fn(async () =>
          'group' in opts ? opts.group : { uuid: 'group-1' }
        ),
      },
      beneficiaryToGroup: {
        findMany: jest.fn(async () => [
          {
            beneficiary: {
              uuid: 'b1',
              extras: { total_number_of_family_members: 3 },
            },
          },
          { beneficiary: { uuid: 'b2', extras: null } },
        ]),
      },
    },
    settingsService: {
      getPublic: jest.fn(async (name: string) => {
        if (opts.settingError) throw opts.settingError;
        if (opts.setting === undefined) {
          throw new Error(`Public setting '${name}' not found`);
        }
        return { value: opts.setting };
      }),
    },
  };
  const result = await BeneficiaryService.prototype.suggestAllocation.call(
    // the prototype gives the stub the private helpers
    Object.setPrototypeOf(ctx, BeneficiaryService.prototype),
    {
      beneficiaryGroupId: 'group-1',
      totalTokensReserved: 'total' in opts ? opts.total : 100,
    }
  );
  return { result, ctx };
};

describe('BeneficiaryService.suggestAllocation', () => {
  it('splits equally when the formula setting is missing', async () => {
    const { result, ctx } = await suggest();

    expect(result).toEqual({
      allocations: [
        { beneficiaryId: 'b1', amount: 50 },
        { beneficiaryId: 'b2', amount: 50 },
      ],
      total: 100,
    });
    expect(ctx.settingsService.getPublic).toHaveBeenCalledWith(
      'ALLOCATION_FORMULA_SETTINGS'
    );
    expect(ctx.prisma.beneficiaryToGroup.findMany).toHaveBeenCalledWith({
      where: { groupId: 'group-1', beneficiary: { deletedAt: null } },
      select: { beneficiary: { select: { uuid: true, extras: true } } },
      orderBy: { id: 'asc' },
    });
  });

  it('uses the family size formula without needing a total', async () => {
    const { result } = await suggest({
      total: undefined,
      setting: {
        type: 'family_size',
        base_amount: 100,
        base_family_members: 2,
        extra_per_member: 10,
        extra_amount: 5,
      },
    });

    // b1 has 3 members, b2 has none recorded
    expect(result).toEqual({
      allocations: [
        { beneficiaryId: 'b1', amount: 115 },
        { beneficiaryId: 'b2', amount: 105 },
      ],
      total: 220,
    });
  });

  it('does not fall back to equal when reading the setting fails', async () => {
    await expect(
      suggest({ settingError: new Error('Connection lost') })
    ).rejects.toThrow('Connection lost');
  });

  it('rejects a setting it cannot use', async () => {
    const error = await suggest({ setting: { type: 'family_size' } }).catch(
      (e) => e
    );

    expect(error.getError()).toMatchObject({
      code: 'INVALID_ALLOCATION_FORMULA_SETTINGS',
    });
  });

  it('rejects an unknown group', async () => {
    const error = await suggest({ group: null }).catch((e) => e);

    expect(error.getError()).toMatchObject({
      code: 'BENEFICIARY_GROUP_NOT_FOUND',
    });
  });
});
