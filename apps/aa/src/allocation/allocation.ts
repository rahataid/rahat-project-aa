import { RpcException } from '@nestjs/microservices';

export type StoredAllocations = Record<string, number>; // beneficiary uuid -> amount

export function getAllocations(
  reservation: { numberOfTokens: number; allocations?: unknown },
  memberIds: string[]
): Map<string, number> {
  const ids = [...new Set(memberIds)];
  const saved = reservation.allocations as StoredAllocations | null | undefined;

  return new Map(
    ids.map((id) => [
      id,
      saved ? saved[id] ?? 0 : reservation.numberOfTokens / ids.length,
    ])
  );
}

// What each of `wallets` may return to the distribution wallet. Only amounts above
// 0 are listed: a wallet that is left out returns nothing.
export function getReturnAmounts(
  reservation: { numberOfTokens: number; allocations?: unknown },
  members: { uuid: string; walletAddress: string }[],
  wallets: string[]
): Record<string, number> {
  const shares = getAllocations(
    reservation,
    members.map((member) => member.uuid)
  );
  const returning = new Set(wallets);

  return Object.fromEntries(
    members
      .filter((m) => returning.has(m.walletAddress) && shares.get(m.uuid)! > 0)
      .map((m) => [m.walletAddress, shares.get(m.uuid)!])
  );
}

// A submitted list must be exactly what was computed: one entry per member.
export function assertAllocationsMatch(
  input: { beneficiaryId: string; amount: number }[],
  expected: StoredAllocations
): void {
  const remaining = new Map(Object.entries(expected));
  const matches =
    Array.isArray(input) &&
    remaining.size > 0 &&
    input.length === remaining.size &&
    // delete() makes a repeated beneficiary fail on its second entry
    input.every(
      (entry) =>
        remaining.get(entry?.beneficiaryId) === entry?.amount &&
        remaining.delete(entry?.beneficiaryId)
    );

  if (!matches) {
    throw new RpcException({
      message:
        'The allocations are out of date. Fetch the suggested allocations again.',
      code: 'ALLOCATIONS_OUTDATED',
    });
  }
}
