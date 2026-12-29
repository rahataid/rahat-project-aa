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
