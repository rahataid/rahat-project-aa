-- CreateEnum
CREATE TYPE "ApprovalEntityType" AS ENUM ('PAYOUT', 'DISBURSEMENT');

-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "ApprovalVerdict" AS ENUM ('APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "tbl_approval_requests" (
    "id" SERIAL NOT NULL,
    "uuid" UUID NOT NULL,
    "entityType" "ApprovalEntityType" NOT NULL,
    "entityUuid" TEXT NOT NULL,
    "payload" JSONB,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "approvedLevels" INTEGER NOT NULL DEFAULT 0,
    "executedAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "requestedById" INTEGER,
    "requestedByName" TEXT,
    "requestedByEmail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3),

    CONSTRAINT "tbl_approval_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tbl_approval_decisions" (
    "id" SERIAL NOT NULL,
    "approvalRequestId" INTEGER NOT NULL,
    "level" INTEGER NOT NULL,
    "label" TEXT NOT NULL,
    "permission" TEXT NOT NULL,
    "verdict" "ApprovalVerdict" NOT NULL,
    "note" TEXT,
    "decidedById" INTEGER NOT NULL,
    "decidedByName" TEXT,
    "decidedByEmail" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tbl_approval_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tbl_approval_requests_uuid_key" ON "tbl_approval_requests"("uuid");

-- CreateIndex
CREATE INDEX "tbl_approval_requests_entityType_entityUuid_idx" ON "tbl_approval_requests"("entityType", "entityUuid");

-- CreateIndex
CREATE INDEX "tbl_approval_requests_status_executedAt_idx" ON "tbl_approval_requests"("status", "executedAt");

-- CreateIndex
CREATE INDEX "tbl_approval_requests_entityType_status_approvedLevels_idx" ON "tbl_approval_requests"("entityType", "status", "approvedLevels");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_approval_decisions_approvalRequestId_level_key" ON "tbl_approval_decisions"("approvalRequestId", "level");

-- CreateIndex
CREATE UNIQUE INDEX "tbl_approval_decisions_approvalRequestId_decidedById_key" ON "tbl_approval_decisions"("approvalRequestId", "decidedById");

-- AddForeignKey
ALTER TABLE "tbl_approval_decisions" ADD CONSTRAINT "tbl_approval_decisions_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "tbl_approval_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE UNIQUE INDEX "tbl_approval_requests_live_entity_key" ON "tbl_approval_requests"("entityType", "entityUuid") WHERE "status" <> 'REJECTED';
