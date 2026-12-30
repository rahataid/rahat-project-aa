import { readFamilySize } from '../../../utils/family-size';
import { StatCalcContext, StatCalculator } from '../types';

export const totalFamilyMembersCalculator: StatCalculator = {
  key: 'TOTAL_NUMBER_FAMILY_MEMBERS',
  async run({ allExtras }: StatCalcContext) {
    const count = allExtras.reduce(
      (sum, ben) => sum + (readFamilySize(ben.extras) ?? 0),
      0
    );

    return {
      name: 'total_number_family_members',
      data: { count },
      group: 'beneficiary',
    };
  },
};
