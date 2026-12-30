import { RpcException } from '@nestjs/microservices';
import { StoredAllocations } from './allocation';

type Member = { uuid: string; extras?: unknown };
type Settings = Record<string, unknown>; // the setting's fields, keys lowercased
type Formula = (
  members: Member[],
  settings: Settings,
  total?: number // entered by the user; only used by formulas that split it
) => number[];

const fail = (code: string, message: string, params = {}): never => {
  throw new RpcException({ message, code, params });
};

function readWholeNumber(settings: Settings, key: string, fallback?: number) {
  const raw = settings[key] ?? fallback;
  const number = raw === '' || raw === undefined ? NaN : Number(raw);
  if (!Number.isInteger(number) || number < 0) {
    fail(
      'INVALID_ALLOCATION_FORMULA_SETTINGS',
      `Allocation formula setting '${key}' must be a whole number of 0 or more.`,
      { key }
    );
  }
  return number;
}

const equalSplit: Formula = ({ length: count }, _settings, total) => {
  if (!Number.isInteger(total) || total < count) {
    fail(
      'ALLOCATION_TOTAL_TOO_SMALL',
      `Total ${total} cannot be split into whole, non-zero amounts for ${count} beneficiaries.`,
      { total, members: count }
    );
  }
  const share = Math.floor(total / count);
  const leftover = total % count;
  return Array.from({ length: count }, (_, i) =>
    i < leftover ? share + 1 : share
  );
};

const familySize: Formula = (members, settings) => {
  const baseAmount = readWholeNumber(settings, 'base_amount');
  const baseMembers = readWholeNumber(settings, 'base_family_members');
  const extraPerMember = readWholeNumber(settings, 'extra_per_member');
  const extraAmount = readWholeNumber(settings, 'extra_amount', 0);

  return members.map(({ extras }) => {
    const size = Math.floor(
      Number((extras as any)?.total_number_of_family_members)
    );
    // Unknown or smaller families get nothing extra, never a deduction.
    const additional = Number.isFinite(size)
      ? Math.max(size - baseMembers, 0)
      : 0;
    const amount = baseAmount + additional * extraPerMember + extraAmount;

    if (amount <= 0) {
      fail(
        'INVALID_ALLOCATION_FORMULA_SETTINGS',
        'Allocation formula settings give a beneficiary no amount.'
      );
    }
    return amount;
  });
};

const FORMULAS = {
  equal: equalSplit,
  family_size: familySize,
};

export type AllocationFormula = {
  type: keyof typeof FORMULAS;
  settings: Settings;
};

// Reads the ALLOCATION_FORMULA_SETTINGS value. A missing or unknown type means
// an equal split.
export function parseFormula(value: unknown): AllocationFormula {
  // settings.add uppercases object keys when storing.
  const settings = Object.fromEntries(
    Object.entries((value as object) ?? {}).map(([key, v]) => [
      key.toLowerCase(),
      v,
    ])
  );
  const type = String(settings['type']);
  const isKnown = Object.prototype.hasOwnProperty.call(FORMULAS, type);

  return {
    type: isKnown ? (type as AllocationFormula['type']) : 'equal',
    settings,
  };
}

export function suggestAmounts(
  members: Member[],
  { type, settings }: AllocationFormula,
  total?: number
): StoredAllocations {
  const amounts = FORMULAS[type](members, settings, total);
  return Object.fromEntries(members.map((m, i) => [m.uuid, amounts[i]]));
}
