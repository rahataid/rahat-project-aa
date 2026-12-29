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
      totalTokensReserved: opts.total ?? 100,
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
      'PROJECTINFO'
    );
    expect(ctx.prisma.beneficiaryToGroup.findMany).toHaveBeenCalledWith({
      where: { groupId: 'group-1', beneficiary: { deletedAt: null } },
      select: { beneficiary: { select: { uuid: true, extras: true } } },
      orderBy: { id: 'asc' },
    });
  });

  it.each(['ALLOCATION_FORMULA', 'allocation_formula'])(
    'uses the formula named by PROJECTINFO %s',
    async (key) => {
      const { result } = await suggest({
        setting: { ACTIVE_YEAR: '2024', [key]: 'family_size' },
      });

      expect(result.allocations).toEqual([
        { beneficiaryId: 'b1', amount: 75 },
        { beneficiaryId: 'b2', amount: 25 },
      ]);
    }
  );

  it.each([
    ['no formula key', { ACTIVE_YEAR: '2024' }],
    ['a null value', null],
  ])('splits equally when PROJECTINFO has %s', async (_, setting) => {
    const { result } = await suggest({ setting });

    expect(result.allocations.map((a) => a.amount)).toEqual([50, 50]);
  });

  it('does not fall back to equal when reading the setting fails', async () => {
    await expect(
      suggest({ settingError: new Error('Connection lost') })
    ).rejects.toThrow('Connection lost');
  });

  it.each([
    ['a non-string formula', { ALLOCATION_FORMULA: 5 }],
    ['an empty formula', { ALLOCATION_FORMULA: '' }],
    ['an unknown formula', { ALLOCATION_FORMULA: 'by_land' }],
  ])('rejects %s', async (_, setting) => {
    const error = await suggest({ setting }).catch((e) => e);

    expect(error.getError?.()).toMatchObject({
      code: 'UNKNOWN_ALLOCATION_FORMULA',
    });
  });

  it('rejects an unknown group', async () => {
    const error = await suggest({ group: null }).catch((e) => e);

    expect(error.getError()).toMatchObject({
      code: 'BENEFICIARY_GROUP_NOT_FOUND',
    });
  });
});
