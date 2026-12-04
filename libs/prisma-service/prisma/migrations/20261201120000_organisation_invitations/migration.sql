-- Flow 1 Part 2 — Kind O (agency official) and Kind A (platform administrator) invitations.
-- FLOW-ONB-02 Annex C. Kind M stays in org_invitations, unchanged; no backfill (Annex C.4).
-- Rows are never deleted: each is permanent control evidence, so every foreign key is RESTRICT.

-- CreateTable
CREATE TABLE "organisation_invitations" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "email" VARCHAR(500) NOT NULL,
    "status" TEXT NOT NULL,
    "orgName" VARCHAR(500),
    "registrationNumber" VARCHAR(100),
    "purpose" TEXT,
    "purposeNote" TEXT,
    "designationId" UUID,
    "accreditationId" UUID,
    "registeredOrgId" UUID,
    "requiresApproval" BOOLEAN NOT NULL,
    "approvedBy" UUID,
    "approvedAt" TIMESTAMPTZ(6),
    "approvalDeadline" TIMESTAMPTZ(6),
    "rejectedBy" UUID,
    "rejectedAt" TIMESTAMPTZ(6),
    "rejectReason" TEXT,
    "infoRequestedBy" UUID,
    "infoRequestedAt" TIMESTAMPTZ(6),
    "infoRequest" TEXT,
    "infoRespondedAt" TIMESTAMPTZ(6),
    "infoResponse" TEXT,
    "issuedByRoot" BOOLEAN NOT NULL DEFAULT false,
    "rootCustodians" TEXT[],
    "rootReason" TEXT,
    "sentAt" TIMESTAMPTZ(6),
    "lastSentAt" TIMESTAMPTZ(6),
    "expiresAt" TIMESTAMPTZ(6),
    "acceptedBy" UUID,
    "acceptedAt" TIMESTAMPTZ(6),
    "declinedAt" TIMESTAMPTZ(6),
    "revokedBy" UUID,
    "revokedAt" TIMESTAMPTZ(6),
    "revokeReason" TEXT,
    "voidedAt" TIMESTAMPTZ(6),
    "voidReason" TEXT,

    CONSTRAINT "organisation_invitations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "organisation_invitations_status_expiresAt_idx" ON "organisation_invitations"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "organisation_invitations_status_approvalDeadline_idx" ON "organisation_invitations"("status", "approvalDeadline");

-- CreateIndex
CREATE INDEX "organisation_invitations_createdBy_status_idx" ON "organisation_invitations"("createdBy", "status");

-- CreateIndex
CREATE INDEX "organisation_invitations_email_status_idx" ON "organisation_invitations"("email", "status");

-- AddForeignKey
ALTER TABLE "organisation_invitations" ADD CONSTRAINT "organisation_invitations_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organisation_invitations" ADD CONSTRAINT "organisation_invitations_approvedBy_fkey" FOREIGN KEY ("approvedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organisation_invitations" ADD CONSTRAINT "organisation_invitations_rejectedBy_fkey" FOREIGN KEY ("rejectedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organisation_invitations" ADD CONSTRAINT "organisation_invitations_infoRequestedBy_fkey" FOREIGN KEY ("infoRequestedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organisation_invitations" ADD CONSTRAINT "organisation_invitations_acceptedBy_fkey" FOREIGN KEY ("acceptedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organisation_invitations" ADD CONSTRAINT "organisation_invitations_revokedBy_fkey" FOREIGN KEY ("revokedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organisation_invitations" ADD CONSTRAINT "organisation_invitations_registeredOrgId_fkey" FOREIGN KEY ("registeredOrgId") REFERENCES "organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- Annex C.3 — rules the database enforces, added by hand: Prisma's schema language cannot express
-- partial unique indexes or CHECK constraints (as in the org_dids_single_primary_unique and
-- org_agent_migrations migrations). The service checks each rule first to return the right error
-- path; these are the backstop. Not enforced here, because each needs state outside this row:
-- the approver is not the root account (E13), admins are active (P7, P8), anchoring (P9), the S9
-- condition, and the expiry periods.
-- ---------------------------------------------------------------------------------------------

-- One live invitation per address and purpose (§7.2 idempotency)
CREATE UNIQUE INDEX "organisation_invitations_one_live_kind_o_unique"
    ON "organisation_invitations" ("email", "purpose")
    WHERE "kind" = 'ORGANISATION' AND "status" IN ('PENDING_APPROVAL', 'PENDING');
CREATE UNIQUE INDEX "organisation_invitations_one_live_kind_a_unique"
    ON "organisation_invitations" ("email")
    WHERE "kind" = 'PLATFORM_ADMIN' AND "status" IN ('PENDING_APPROVAL', 'PENDING');

ALTER TABLE "organisation_invitations"
  ADD CONSTRAINT "organisation_invitations_kind_check"
    CHECK ("kind" IN ('ORGANISATION', 'PLATFORM_ADMIN')),
  ADD CONSTRAINT "organisation_invitations_status_check"
    CHECK ("status" IN ('PENDING_APPROVAL', 'PENDING', 'ACCEPTED', 'DECLINED',
                        'REJECTED', 'EXPIRED', 'REVOKED', 'VOID')),
  ADD CONSTRAINT "organisation_invitations_email_normalised_check"
    CHECK ("email" = lower(btrim("email"))),
  -- Kind O names an organisation and a purpose; Kind A names neither. The IS NOT NULL is needed:
  -- a NULL purpose makes IN (...) NULL, and a CHECK that evaluates to NULL passes
  ADD CONSTRAINT "organisation_invitations_target_check"
    CHECK (("kind" = 'ORGANISATION' AND "orgName" IS NOT NULL AND "purpose" IS NOT NULL
            AND "purpose" IN ('FOUNDATIONAL_ISSUER', 'ACCREDITATION', 'BUSINESS_REGISTRATION'))
        OR ("kind" = 'PLATFORM_ADMIN' AND "orgName" IS NULL AND "registrationNumber" IS NULL
            AND "purpose" IS NULL AND "registeredOrgId" IS NULL
            AND "designationId" IS NULL AND "accreditationId" IS NULL)),
  ADD CONSTRAINT "organisation_invitations_link_check"
    CHECK (("designationId" IS NULL OR "purpose" = 'FOUNDATIONAL_ISSUER')
       AND ("accreditationId" IS NULL OR "purpose" = 'ACCREDITATION')),
  -- P3: approval follows the purpose; every Kind A needs it unless issued under S9
  ADD CONSTRAINT "organisation_invitations_approval_rule_check"
    CHECK ("requiresApproval" = CASE
             WHEN "issuedByRoot" THEN false
             WHEN "kind" = 'PLATFORM_ADMIN' THEN true
             ELSE "purpose" <> 'BUSINESS_REGISTRATION' END),
  -- S2: proposer and approver are distinct
  ADD CONSTRAINT "organisation_invitations_distinct_approver_check"
    CHECK ("approvedBy" IS NULL OR "approvedBy" <> "createdBy"),
  -- S2: without approval, only PENDING_APPROVAL or a terminal state reachable from it
  ADD CONSTRAINT "organisation_invitations_approved_to_proceed_check"
    CHECK (NOT "requiresApproval" OR "approvedBy" IS NOT NULL
           OR "status" IN ('PENDING_APPROVAL', 'REJECTED', 'EXPIRED', 'REVOKED')),
  -- S9: root issues Kind A only, and names its custodians
  ADD CONSTRAINT "organisation_invitations_root_check"
    CHECK (NOT "issuedByRoot"
           OR ("kind" = 'PLATFORM_ADMIN' AND coalesce(cardinality("rootCustodians"), 0) > 0)),
  ADD CONSTRAINT "organisation_invitations_pending_expiry_check"
    CHECK ("status" <> 'PENDING' OR "expiresAt" IS NOT NULL),
  -- E16: a refusal names the approver and gives a reason
  ADD CONSTRAINT "organisation_invitations_rejection_check"
    CHECK ("status" <> 'REJECTED'
           OR ("rejectedBy" IS NOT NULL AND coalesce(btrim("rejectReason"), '') <> ''));
