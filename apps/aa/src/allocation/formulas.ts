import { RpcException } from '@nestjs/microservices';
import { StoredAllocations } from './allocation';

export type AllocationFormula =
  | { type: 'equal' }
  | {
      type: 'family_size';
      baseAmount: number;
      baseFamilyMembers: number;
      extraPerMember: number;
      extraAmount: number;
    };

type Member = { uuid: string; extras?: unknown };

const fail = (code: string, message: string, params = {}): never => {
  throw new RpcException({ message, code, params });
};

// Reads the ALLOCATION_FORMULA_SETTINGS value.
export function parseFormula(value: unknown): AllocationFormula {
  // settings.add uppercases object keys when storing.
  const fields = Object.fromEntries(
    Object.entries((value as object) ?? {}).map(([k, v]) => [
      k.toLowerCase(),
      v,
    ])
  );
  const { type } = fields;

  if (type === 'equal') return { type };
  if (type !== 'family_size') {
    return fail(
      'UNKNOWN_ALLOCATION_FORMULA',
      `Unknown allocation formula: ${type}`,
      { type }
    );
  }

  // Whole numbers only: token amounts are stored as integers.
  const whole = (key: string, fallback?: number) => {
    const raw = fields[key] ?? fallback;
    const number = raw === '' || raw === undefined ? NaN : Number(raw);
    return Number.isInteger(number) && number >= 0
      ? number
      : fail(
          'INVALID_ALLOCATION_FORMULA_SETTINGS',
          `Allocation formula setting '${key}' must be a whole number of 0 or more.`,
          { key }
        );
  };

  return {
    type,
    baseAmount: whole('base_amount'),
    baseFamilyMembers: whole('base_family_members'),
    extraPerMember: whole('extra_per_member'),
    extraAmount: whole('extra_amount', 0),
  };
}

// base_amount + (family members - base members) * extra per member + extra amount
function byFamilySize(
  { extras }: Member,
  formula: Extract<AllocationFormula, { type: 'family_size' }>
) {
  const size = Math.floor(
    Number((extras as any)?.total_number_of_family_members)
  );
  // Unknown or smaller than the base family gets no extra, never a deduction.
  const additional =
    Number.isFinite(size) && size > formula.baseFamilyMembers
      ? size - formula.baseFamilyMembers
      : 0;
  return (
    formula.baseAmount +
    additional * formula.extraPerMember +
    formula.extraAmount
  );
}

// Whole numbers summing to total, leftovers in member order.
function equalShares(count: number, total: number) {
  if (!Number.isInteger(total) || total < count) {
    fail(
      'ALLOCATION_TOTAL_TOO_SMALL',
      `Total ${total} cannot be split into whole, non-zero amounts for ${count} beneficiaries.`,
      { total, members: count }
    );
  }
  return Array.from(
    { length: count },
    (_, i) => Math.floor(total / count) + (i < total % count ? 1 : 0)
  );
}

// total is only used by 'equal'; family_size derives it from the amounts.
export function suggestAmounts(
  members: Member[],
  formula: AllocationFormula,
  total?: number
): StoredAllocations {
  let amounts: number[];
  if (formula.type === 'equal') {
    amounts = equalShares(members.length, total);
  } else {
    amounts = members.map((member) => byFamilySize(member, formula));
    if (amounts.some((amount) => amount <= 0)) {
      fail(
        'INVALID_ALLOCATION_FORMULA_SETTINGS',
        'Allocation formula settings give a beneficiary no amount.'
      );
    }
  }

  return Object.fromEntries(members.map((m, i) => [m.uuid, amounts[i]]));
}
