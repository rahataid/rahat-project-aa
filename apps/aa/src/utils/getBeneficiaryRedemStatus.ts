import { Payouts } from '@prisma/client';

export type RedeemStatus =
  | 'FAILED'
  | 'PARTIALLY_COMPLETED'
  | 'COMPLETED'
  | 'NOT_STARTED'
  | 'PENDING';

// a beneficiaryRedeem status that marks one leg (fiat/token) of a redemption as done —
// used to decide whether a payout-completion check needs to run after a status write
export const REDEEM_COMPLETED_STATUSES = [
  'COMPLETED',
  'FIAT_TRANSACTION_COMPLETED',
  'TOKEN_TRANSACTION_COMPLETED',
];

// final leg only: the beneficiary actually received money (FSP token leg alone doesn't count)
export const REDEEM_PAID_STATUSES = ['COMPLETED', 'FIAT_TRANSACTION_COMPLETED'];

export type PayoutWithRelations = Payouts & {
  beneficiaryGroupToken?: {
    uuid: string;
    status: string;
    numberOfTokens: number;
    allocations?: unknown;
    isDisbursed: boolean;
    createdBy: string;
    beneficiaryGroup?: {
      beneficiaries?: { beneficiaryId: string }[];
      _count?: {
        beneficiaries: number;
      };
    };
  } | null;
  beneficiaryRedeem: { status: string; amount?: number }[];
};

// Members an FSP payout with saved amounts pays: someone who joined after the
// reservation has none. Null when nothing is saved (or VENDOR): count everyone.
export function countPayableMembers(payout: {
  type: string;
  beneficiaryGroupToken?: {
    allocations?: unknown;
    beneficiaryGroup?: { beneficiaries?: any[] };
  } | null;
}): number | null {
  const token = payout.beneficiaryGroupToken;
  const saved = token?.allocations as Record<string, number> | null | undefined;
  if (payout.type !== 'FSP' || !saved) return null;

  return token.beneficiaryGroup.beneficiaries.filter(
    (b) => saved[b.beneficiaryId] > 0
  ).length;
}

export function calculatePayoutStatus(
  payout: PayoutWithRelations
): RedeemStatus {
  const FAILED_STATUSES = [
    'FAILED',
    'FIAT_TRANSACTION_FAILED',
    'TOKEN_TRANSACTION_FAILED',
    // redeem cancelled by a skipped payout (double fund assignment); the payout still renders as failed
    'CANCELLED',
  ];
  const COMPLETED_STATUSES = REDEEM_COMPLETED_STATUSES;
  const PENDING_STATUSES = [
    'PENDING',
    'FIAT_TRANSACTION_INITIATED',
    'TOKEN_TRANSACTION_INITIATED',
  ];

  const redeemStatuses = payout.beneficiaryRedeem.map((r) => r.status);
  const redeemCount = redeemStatuses.length;

  const beneficiariesCount =
    countPayableMembers(payout) ??
    (payout.beneficiaryGroupToken?.beneficiaryGroup?._count?.beneficiaries ||
      0);
  const expectedCount =
    payout.type === 'FSP' && payout.payoutProcessorId !== 'manual-bank-transfer' ? beneficiariesCount * 2 : beneficiariesCount;

  if (redeemCount === 0) return 'NOT_STARTED';
  if (redeemStatuses.some((s) => FAILED_STATUSES.includes(s))) {
    // final leg only: FSP token leg (TOKEN_TRANSACTION_COMPLETED) alone means no money reached the beneficiary
    const anyPaid = redeemStatuses.some((s) =>
      REDEEM_PAID_STATUSES.includes(s)
    );
    return anyPaid ? 'PARTIALLY_COMPLETED' : 'FAILED';
  }

  if (redeemCount === expectedCount) {
    if (redeemStatuses.every((s) => COMPLETED_STATUSES.includes(s)))
      return 'COMPLETED';
    if (redeemStatuses.some((s) => PENDING_STATUSES.includes(s)))
      return 'PENDING';
    return 'NOT_STARTED';
  }

  return 'PENDING';
}

export function isPayoutClosed(extras: unknown): boolean {
  const marks = (extras ?? {}) as { cancelledBy?: unknown; rejectedBy?: unknown };
  return !!marks.cancelledBy || !!marks.rejectedBy;
}
