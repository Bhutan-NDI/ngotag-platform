-- Flow 5 Part 1 — the designation register. EW-FLOW5-SD Annex A.1, A.2 and A.6.
-- Rows are never deleted or overwritten: each is permanent control evidence, so every foreign key is RESTRICT.

-- CreateTable
CREATE TABLE "foundational_designations" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "orgId" UUID,
    "legalBasis" TEXT NOT NULL,
    "approvedBy" UUID,
    "approvedAt" TIMESTAMPTZ(6),
    "acceptedBy" UUID,
    "acceptedAt" TIMESTAMPTZ(6),
    "publishingDid" VARCHAR,
    "didMethodAtActivation" VARCHAR,
    "trustRegistryEntryId" INTEGER,
    "activatedAt" TIMESTAMPTZ(6),
    "effectiveFrom" TIMESTAMPTZ(6),
    "effectiveTo" TIMESTAMPTZ(6),
    "withdrawnBy" UUID,
    "withdrawnAt" TIMESTAMPTZ(6),
    "withdrawReason" TEXT,
    "reason" TEXT,

    CONSTRAINT "foundational_designations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "foundational_designation_scopes" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "designationId" UUID NOT NULL,
    "designationStatus" TEXT NOT NULL DEFAULT 'PENDING',
    "entityType" VARCHAR NOT NULL,
    "credentialType" VARCHAR NOT NULL,

    CONSTRAINT "foundational_designation_scopes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "foundational_designations_status_idx" ON "foundational_designations"("status");

-- CreateIndex
CREATE INDEX "foundational_designations_orgId_status_idx" ON "foundational_designations"("orgId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "foundational_designations_id_status_key" ON "foundational_designations"("id", "status");

-- CreateIndex
CREATE INDEX "foundational_designation_scopes_entityType_idx" ON "foundational_designation_scopes"("entityType");

-- CreateIndex
CREATE UNIQUE INDEX "foundational_designation_scopes_designationId_entityType_cr_key" ON "foundational_designation_scopes"("designationId", "entityType", "credentialType");

-- AddForeignKey
ALTER TABLE "foundational_designations" ADD CONSTRAINT "foundational_designations_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "foundational_designations" ADD CONSTRAINT "foundational_designations_approvedBy_fkey" FOREIGN KEY ("approvedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "foundational_designations" ADD CONSTRAINT "foundational_designations_acceptedBy_fkey" FOREIGN KEY ("acceptedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "foundational_designations" ADD CONSTRAINT "foundational_designations_withdrawnBy_fkey" FOREIGN KEY ("withdrawnBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "foundational_designations" ADD CONSTRAINT "foundational_designations_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "foundational_designation_scopes" ADD CONSTRAINT "foundational_designation_scopes_designationId_designationS_fkey" FOREIGN KEY ("designationId", "designationStatus") REFERENCES "foundational_designations"("id", "status") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "foundational_designation_scopes" ADD CONSTRAINT "foundational_designation_scopes_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- Rules the database enforces, added by hand: Prisma's schema language cannot express CHECK
-- constraints or triggers. The service checks each rule first to return the right error; these
-- are the backstop. Not enforced here, because each needs state outside this row: the approver
-- and the withdrawer are active Platform Admins and not the root account, the activation checks
-- (P1-P8), and that the primary DID is a did:ethr.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE "foundational_designations"
  ADD CONSTRAINT "foundational_designations_kind_check"
    CHECK ("kind" IN ('NEW_ORGANISATION', 'EXISTING_ORGANISATION')),
  ADD CONSTRAINT "foundational_designations_status_check"
    CHECK ("status" IN ('PENDING', 'ACTIVE', 'WITHDRAWN')),
  ADD CONSTRAINT "foundational_designations_legal_basis_check"
    CHECK (btrim("legalBasis") <> ''),
  -- Kind E names its organisation at the proposal; Kind N gets it when the organisation is registered
  ADD CONSTRAINT "foundational_designations_kind_org_check"
    CHECK ("kind" = 'NEW_ORGANISATION' OR "orgId" IS NOT NULL),
  -- S2: proposer and approver are distinct
  ADD CONSTRAINT "foundational_designations_distinct_approver_check"
    CHECK ("approvedBy" IS NULL OR "approvedBy" <> "createdBy"),
  ADD CONSTRAINT "foundational_designations_approval_pair_check"
    CHECK (("approvedBy" IS NULL) = ("approvedAt" IS NULL)),
  ADD CONSTRAINT "foundational_designations_acceptance_pair_check"
    CHECK (("acceptedBy" IS NULL) = ("acceptedAt" IS NULL)),
  -- Nothing is ACTIVE without approval, acceptance and what activation recorded
  ADD CONSTRAINT "foundational_designations_active_check"
    CHECK ("status" <> 'ACTIVE'
           OR ("orgId" IS NOT NULL AND "approvedBy" IS NOT NULL AND "acceptedBy" IS NOT NULL
               AND "publishingDid" IS NOT NULL AND "didMethodAtActivation" IS NOT NULL
               AND "trustRegistryEntryId" IS NOT NULL AND "activatedAt" IS NOT NULL
               AND "effectiveFrom" IS NOT NULL AND "withdrawnAt" IS NULL)),
  -- §5.1: a withdrawal names its path; the people's paths name who and why
  ADD CONSTRAINT "foundational_designations_withdrawal_check"
    CHECK ("status" <> 'WITHDRAWN'
           OR ("withdrawnAt" IS NOT NULL AND "withdrawReason" IS NOT NULL
               AND "withdrawReason" IN ('REFUSED', 'DECLINED', 'HANDOVER_DECLINED', 'INVITATION_EXPIRED',
                                        'INVITATION_REVOKED', 'INVITATION_DECLINED', 'INVITATION_VOID', 'WITHDRAWN_BY_NDI')
               AND ("withdrawReason" IN ('INVITATION_EXPIRED', 'INVITATION_VOID') OR "withdrawnBy" IS NOT NULL)
               AND ("withdrawReason" NOT IN ('REFUSED', 'DECLINED', 'WITHDRAWN_BY_NDI')
                    OR coalesce(btrim("reason"), '') <> ''))),
  ADD CONSTRAINT "foundational_designations_pending_check"
    CHECK ("status" <> 'PENDING'
           OR ("activatedAt" IS NULL AND "withdrawnAt" IS NULL AND "effectiveFrom" IS NULL AND "effectiveTo" IS NULL)),
  ADD CONSTRAINT "foundational_designations_effective_check"
    CHECK ("effectiveTo" IS NULL OR ("effectiveFrom" IS NOT NULL AND "effectiveTo" >= "effectiveFrom"));

ALTER TABLE "foundational_designation_scopes"
  ADD CONSTRAINT "foundational_designation_scopes_entity_type_check"
    CHECK ("entityType" = btrim("entityType") AND "entityType" <> ''),
  ADD CONSTRAINT "foundational_designation_scopes_credential_type_check"
    CHECK ("credentialType" = btrim("credentialType") AND "credentialType" <> '');

-- D5: at most one ACTIVE designation per entity type, by exclusion: another designation cannot share an entity type
-- while ACTIVE, but one designation may hold several credential types for it. Unlike the lock below, this holds
-- under REPEATABLE READ.
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "foundational_designation_scopes"
  ADD CONSTRAINT "foundational_designation_scopes_one_active_per_entity_type"
    EXCLUDE USING gist ("entityType" WITH =, "designationId" WITH <>) WHERE ("designationStatus" = 'ACTIVE');

-- Activating takes a lock per entity type in scope and
-- refuses when another designation is ACTIVE for any of them (E5), naming it, so two concurrent activations
-- cannot both succeed, and the error names the incumbent. Also: WITHDRAWN is terminal, ACTIVE never goes back to PENDING, nothing is deleted, and
-- who proposed, approved and accepted it, its kind, organisation and legal basis are never overwritten.
CREATE OR REPLACE FUNCTION foundational_designations_guard()
RETURNS trigger AS $$
DECLARE
    incumbent_id uuid;
    incumbent_type text;
    scope_type text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW."status" <> 'PENDING' THEN
            RAISE EXCEPTION 'Designation % must start PENDING, not %', NEW."id", NEW."status" USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Designation % is permanent evidence and cannot be deleted', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD."status" = 'WITHDRAWN' THEN
        RAISE EXCEPTION 'Designation % is withdrawn and cannot change', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."status" = 'ACTIVE' AND NEW."status" = 'PENDING' THEN
        RAISE EXCEPTION 'Designation % is active and cannot go back to pending', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF NEW."id" IS DISTINCT FROM OLD."id"
       OR NEW."createdBy" IS DISTINCT FROM OLD."createdBy"
       OR NEW."kind" IS DISTINCT FROM OLD."kind"
       OR NEW."legalBasis" IS DISTINCT FROM OLD."legalBasis"
       OR (OLD."orgId" IS NOT NULL AND NEW."orgId" IS DISTINCT FROM OLD."orgId")
       OR (OLD."approvedBy" IS NOT NULL AND (NEW."approvedBy" IS DISTINCT FROM OLD."approvedBy" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt"))
       OR (OLD."acceptedBy" IS NOT NULL AND (NEW."acceptedBy" IS DISTINCT FROM OLD."acceptedBy" OR NEW."acceptedAt" IS DISTINCT FROM OLD."acceptedAt")) THEN
        RAISE EXCEPTION 'Designation %: who proposed, approved and accepted it, its kind, organisation and legal basis cannot be changed', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD."status" = 'ACTIVE'
       AND (NEW."publishingDid" IS DISTINCT FROM OLD."publishingDid"
            OR NEW."didMethodAtActivation" IS DISTINCT FROM OLD."didMethodAtActivation"
            OR NEW."trustRegistryEntryId" IS DISTINCT FROM OLD."trustRegistryEntryId"
            OR NEW."effectiveFrom" IS DISTINCT FROM OLD."effectiveFrom"
            OR NEW."activatedAt" IS DISTINCT FROM OLD."activatedAt") THEN
        RAISE EXCEPTION 'Designation %: what activation recorded cannot be changed', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD."status" = 'PENDING' AND NEW."status" = 'WITHDRAWN'
       AND (NEW."publishingDid" IS DISTINCT FROM OLD."publishingDid"
            OR NEW."didMethodAtActivation" IS DISTINCT FROM OLD."didMethodAtActivation"
            OR NEW."trustRegistryEntryId" IS DISTINCT FROM OLD."trustRegistryEntryId"
            OR NEW."effectiveFrom" IS DISTINCT FROM OLD."effectiveFrom"
            OR NEW."activatedAt" IS DISTINCT FROM OLD."activatedAt") THEN
        RAISE EXCEPTION 'Designation %: a designation that was never activated cannot record activation', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD."status" = 'PENDING' AND NEW."status" = 'ACTIVE' THEN
        IF NOT EXISTS (SELECT 1 FROM "foundational_designation_scopes" WHERE "designationId" = NEW."id") THEN
            RAISE EXCEPTION 'Designation % has no scope and cannot be activated', NEW."id" USING ERRCODE = 'restrict_violation';
        END IF;
        FOR scope_type IN
            SELECT DISTINCT "entityType" FROM "foundational_designation_scopes" WHERE "designationId" = NEW."id" ORDER BY 1
        LOOP
            PERFORM pg_advisory_xact_lock(hashtextextended('designation_active_entity_type:' || scope_type, 0));
        END LOOP;
        SELECT d."id", s."entityType" INTO incumbent_id, incumbent_type
        FROM "foundational_designations" d
        JOIN "foundational_designation_scopes" s ON s."designationId" = d."id"
        WHERE d."status" = 'ACTIVE' AND d."id" <> NEW."id"
          AND s."entityType" IN (SELECT "entityType" FROM "foundational_designation_scopes" WHERE "designationId" = NEW."id")
        ORDER BY d."id" LIMIT 1;
        IF incumbent_id IS NOT NULL THEN
            RAISE EXCEPTION 'Designation % is already ACTIVE for entity type %', incumbent_id, incumbent_type USING ERRCODE = 'restrict_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER foundational_designations_guard_insert
BEFORE INSERT ON "foundational_designations"
FOR EACH ROW
EXECUTE FUNCTION foundational_designations_guard();

CREATE TRIGGER foundational_designations_guard_update
BEFORE UPDATE ON "foundational_designations"
FOR EACH ROW
EXECUTE FUNCTION foundational_designations_guard();

CREATE TRIGGER foundational_designations_guard_delete
BEFORE DELETE ON "foundational_designations"
FOR EACH ROW
EXECUTE FUNCTION foundational_designations_guard();

-- A.2, D6: a scope pair is written with the proposal and never changed. Only the copy of the designation's
-- status moves, through the composite foreign key. A pair cannot be added once the designation has left PENDING
-- or has its second approval: the operating scope stays the two-person-approved scope. The parent row is locked
-- FOR SHARE so an approval and an insert cannot cross.
CREATE OR REPLACE FUNCTION foundational_designation_scopes_guard()
RETURNS trigger AS $$
DECLARE
    approver uuid;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'A designation''s scope cannot be changed or removed' USING ERRCODE = 'restrict_violation';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF (to_jsonb(NEW) - 'designationStatus') IS DISTINCT FROM (to_jsonb(OLD) - 'designationStatus') THEN
            RAISE EXCEPTION 'A designation''s scope cannot be changed or removed' USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW."designationStatus" <> 'PENDING' THEN
        RAISE EXCEPTION 'The scope of designation % cannot be added to once it is %', NEW."designationId", NEW."designationStatus" USING ERRCODE = 'restrict_violation';
    END IF;
    SELECT "approvedBy" INTO approver FROM "foundational_designations" WHERE "id" = NEW."designationId" FOR SHARE;
    IF approver IS NOT NULL THEN
        RAISE EXCEPTION 'The scope of designation % cannot be added to once it is approved', NEW."designationId" USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER foundational_designation_scopes_guard
BEFORE INSERT OR UPDATE OR DELETE ON "foundational_designation_scopes"
FOR EACH ROW
EXECUTE FUNCTION foundational_designation_scopes_guard();

-- FLOW-ONB-02 C.4 item 4: the invitation's designationId now points at a real designation. NOT VALID enforces it
-- for new and changed rows without touching rows written before the table existed, whose ids could not match.
ALTER TABLE "organisation_invitations" ADD CONSTRAINT "organisation_invitations_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "foundational_designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;
