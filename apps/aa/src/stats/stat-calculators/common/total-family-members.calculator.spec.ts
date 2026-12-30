import { totalFamilyMembersCalculator } from './total-family-members.calculator';

describe('totalFamilyMembersCalculator', () => {
  it('counts family_size, else the older key', async () => {
    const allExtras = [
      { extras: { family_size: '6' } },
      { extras: { total_number_of_family_members: 4 } },
      { extras: { family_size: 3, total_number_of_family_members: 9 } },
      { extras: { family_size: '5-7' } },
      { extras: { number_of_family_members: '2' } },
      { extras: null },
    ];
    const stat = await totalFamilyMembersCalculator.run({ allExtras } as any);
    expect(stat).toMatchObject({ data: { count: 15 } });
  });
});
