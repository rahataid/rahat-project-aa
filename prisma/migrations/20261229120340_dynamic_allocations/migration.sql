-- AlterTable
ALTER TABLE "tbl_beneficiaries" ADD COLUMN     "latestAssignedTokens" INTEGER;

-- AlterTable
ALTER TABLE "tbl_beneficiaries_groups_tokens" ADD COLUMN     "allocations" JSONB;
