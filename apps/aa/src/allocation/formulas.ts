import { RpcException } from '@nestjs/microservices';
import { StoredAllocations } from './allocation';

export type FormulaType = 'equal' | 'family_size';

type Member = { uuid: string; extras?: unknown };

const familySize = ({ extras }: Member) => {
  const size = Math.floor(
    Number((extras as any)?.total_number_of_family_members)
  );
  return Number.isFinite(size) && size > 0 ? size : 1;
};

const WEIGHTS: Record<FormulaType, (member: Member) => number> = {
  equal: () => 1,
  family_size: familySize,
};

// Whole numbers summing to total (largest remainder, ties by member order).
export function suggestAmounts(
  members: Member[],
  type: FormulaType,
  total: number
): StoredAllocations {
  if (!Object.prototype.hasOwnProperty.call(WEIGHTS, type)) {
    throw new RpcException({
      message: `Unknown allocation formula: ${type}`,
      code: 'UNKNOWN_ALLOCATION_FORMULA',
      params: { type },
    });
  }

  const weights = members.map(WEIGHTS[type]);
  const weightSum = weights.reduce((a, b) => a + b, 0);
  const amounts = weights.map((w) => Math.floor((total * w) / weightSum));

  const leftover = total - amounts.reduce((a, b) => a + b, 0);
  weights
    .map((w, i) => ({ i, remainder: (total * w) % weightSum }))
    .sort((a, b) => b.remainder - a.remainder || a.i - b.i)
    .slice(0, leftover)
    .forEach(({ i }) => amounts[i]++);

  if (!Number.isInteger(total) || amounts.some((amount) => amount <= 0)) {
    throw new RpcException({
      message: `Total ${total} cannot be split into whole, non-zero amounts for ${members.length} beneficiaries.`,
      code: 'ALLOCATION_TOTAL_TOO_SMALL',
      params: { total, members: members.length },
    });
  }

  return Object.fromEntries(members.map((m, i) => [m.uuid, amounts[i]]));
}
