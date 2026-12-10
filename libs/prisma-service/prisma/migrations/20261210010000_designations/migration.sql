-- Flow 5 Part 1 — the designation register. EW-FLOW5-SD §4.1.
-- Rows are never deleted or overwritten: each is permanent control evidence, so every foreign key is RESTRICT.

-- CreateTable
CREATE TABLE "designations" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "orgId" UUID,
    "legalBasis" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "approvedBy" UUID,
    "approvedAt" TIMESTAMPTZ(6),
    "acceptedBy" UUID,
    "acceptedAt" TIMESTAMPTZ(6),
    "publishingDid" TEXT,
    "didMethodAtActivation" TEXT,
    "effectiveFrom" TIMESTAMPTZ(6),
    "effectiveTo" TIMESTAMPTZ(6),
    "activatedAt" TIMESTAMPTZ(6),
    "withdrawnAt" TIMESTAMPTZ(6),
    "withdrawnBy" UUID,
    "reason" TEXT,

    CONSTRAINT "designations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "designation_scope_items" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "designationId" UUID NOT NULL,
    "entityType" TEXT NOT NULL,
    "credentialType" TEXT NOT NULL,

    CONSTRAINT "designation_scope_items_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "designations_status_idx" ON "designations"("status");

-- CreateIndex
CREATE INDEX "designations_orgId_idx" ON "designations"("orgId");

-- CreateIndex
CREATE INDEX "designation_scope_items_entityType_idx" ON "designation_scope_items"("entityType");

-- CreateIndex
CREATE UNIQUE INDEX "designation_scope_items_designationId_entityType_credential_key" ON "designation_scope_items"("designationId", "entityType", "credentialType");

-- AddForeignKey
ALTER TABLE "designations" ADD CONSTRAINT "designations_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "designations" ADD CONSTRAINT "designations_approvedBy_fkey" FOREIGN KEY ("approvedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "designations" ADD CONSTRAINT "designations_acceptedBy_fkey" FOREIGN KEY ("acceptedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "designations" ADD CONSTRAINT "designations_withdrawnBy_fkey" FOREIGN KEY ("withdrawnBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "designations" ADD CONSTRAINT "designations_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "designation_scope_items" ADD CONSTRAINT "designation_scope_items_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------------------------
-- Rules the database enforces, added by hand: Prisma's schema language cannot express CHECK
-- constraints or triggers. The service checks each rule first to return the right error; these
-- are the backstop. Not enforced here, because each needs state outside this row: the approver
-- is a Platform Admin and not the root account, the activation checks (E1–E4), and that the
-- primary DID is a did:ethr.
-- ---------------------------------------------------------------------------------------------

ALTER TABLE "designations"
  ADD CONSTRAINT "designations_status_check"
    CHECK ("status" IN ('PENDING', 'ACTIVE', 'WITHDRAWN')),
  ADD CONSTRAINT "designations_legal_basis_check"
    CHECK (btrim("legalBasis") <> ''),
  -- S2: proposer and approver are distinct
  ADD CONSTRAINT "designations_distinct_approver_check"
    CHECK ("approvedBy" IS NULL OR "approvedBy" <> "createdBy"),
  ADD CONSTRAINT "designations_approval_pair_check"
    CHECK (("approvedBy" IS NULL) = ("approvedAt" IS NULL)),
  ADD CONSTRAINT "designations_acceptance_pair_check"
    CHECK (("acceptedBy" IS NULL) = ("acceptedAt" IS NULL)),
  -- ACTIVE carries everything the activation recorded (FLOW-ORG-02 step 5)
  ADD CONSTRAINT "designations_active_check"
    CHECK ("status" <> 'ACTIVE'
           OR ("orgId" IS NOT NULL AND "approvedBy" IS NOT NULL AND "acceptedBy" IS NOT NULL
               AND "publishingDid" IS NOT NULL AND "didMethodAtActivation" IS NOT NULL
               AND "activatedAt" IS NOT NULL AND "effectiveFrom" IS NOT NULL AND "withdrawnAt" IS NULL)),
  -- WITHDRAWN names a time and a reason; PENDING has neither activated nor withdrawn
  ADD CONSTRAINT "designations_withdrawn_check"
    CHECK ("status" <> 'WITHDRAWN' OR ("withdrawnAt" IS NOT NULL AND btrim(coalesce("reason", '')) <> '')),
  ADD CONSTRAINT "designations_pending_check"
    CHECK ("status" <> 'PENDING'
           OR ("activatedAt" IS NULL AND "withdrawnAt" IS NULL AND "effectiveFrom" IS NULL AND "effectiveTo" IS NULL)),
  ADD CONSTRAINT "designations_effective_check"
    CHECK ("effectiveTo" IS NULL OR ("effectiveFrom" IS NOT NULL AND "effectiveTo" >= "effectiveFrom"));

ALTER TABLE "designation_scope_items"
  ADD CONSTRAINT "designation_scope_items_entity_type_check"
    CHECK ("entityType" = btrim("entityType") AND "entityType" <> ''),
  ADD CONSTRAINT "designation_scope_items_credential_type_check"
    CHECK ("credentialType" = btrim("credentialType") AND "credentialType" <> '');

-- The register's lifecycle: PENDING -> ACTIVE or WITHDRAWN, ACTIVE -> WITHDRAWN, WITHDRAWN is terminal.
-- Who proposed, approved and accepted, the organisation, the legal basis and what activation recorded are
-- never overwritten. Activating takes a lock per entity type in scope and refuses when another designation
-- is ACTIVE for any of them (D5, E5), so two concurrent activations cannot both succeed.
CREATE OR REPLACE FUNCTION designations_guard()
RETURNS trigger AS $$
DECLARE
    incumbent_id uuid;
    incumbent_type text;
    scope_type text;
BEGIN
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
       OR NEW."legalBasis" IS DISTINCT FROM OLD."legalBasis"
       OR (OLD."orgId" IS NOT NULL AND NEW."orgId" IS DISTINCT FROM OLD."orgId")
       OR (OLD."approvedBy" IS NOT NULL AND (NEW."approvedBy" IS DISTINCT FROM OLD."approvedBy" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt"))
       OR (OLD."acceptedBy" IS NOT NULL AND (NEW."acceptedBy" IS DISTINCT FROM OLD."acceptedBy" OR NEW."acceptedAt" IS DISTINCT FROM OLD."acceptedAt")) THEN
        RAISE EXCEPTION 'Designation %: who proposed, approved and accepted it, its organisation and its legal basis cannot be changed', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD."status" = 'ACTIVE'
       AND (NEW."publishingDid" IS DISTINCT FROM OLD."publishingDid"
            OR NEW."didMethodAtActivation" IS DISTINCT FROM OLD."didMethodAtActivation"
            OR NEW."effectiveFrom" IS DISTINCT FROM OLD."effectiveFrom"
            OR NEW."activatedAt" IS DISTINCT FROM OLD."activatedAt") THEN
        RAISE EXCEPTION 'Designation %: what activation recorded cannot be changed', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD."status" = 'PENDING' AND NEW."status" = 'ACTIVE' THEN
        IF NOT EXISTS (SELECT 1 FROM "designation_scope_items" WHERE "designationId" = NEW."id") THEN
            RAISE EXCEPTION 'Designation % has no scope and cannot be activated', NEW."id" USING ERRCODE = 'restrict_violation';
        END IF;
        FOR scope_type IN
            SELECT DISTINCT "entityType" FROM "designation_scope_items" WHERE "designationId" = NEW."id" ORDER BY 1
        LOOP
            PERFORM pg_advisory_xact_lock(hashtextextended('designation_active_entity_type:' || scope_type, 0));
        END LOOP;
        SELECT d."id", s."entityType" INTO incumbent_id, incumbent_type
        FROM "designations" d
        JOIN "designation_scope_items" s ON s."designationId" = d."id"
        WHERE d."status" = 'ACTIVE' AND d."id" <> NEW."id"
          AND s."entityType" IN (SELECT "entityType" FROM "designation_scope_items" WHERE "designationId" = NEW."id")
        ORDER BY d."id" LIMIT 1;
        IF incumbent_id IS NOT NULL THEN
            RAISE EXCEPTION 'Designation % is already ACTIVE for entity type %', incumbent_id, incumbent_type USING ERRCODE = 'restrict_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER designations_guard_update
BEFORE UPDATE ON "designations"
FOR EACH ROW
EXECUTE FUNCTION designations_guard();

CREATE TRIGGER designations_guard_delete
BEFORE DELETE ON "designations"
FOR EACH ROW
EXECUTE FUNCTION designations_guard();

-- The scope is added while the designation is PENDING, and never updated or deleted (D6, S3).
CREATE OR REPLACE FUNCTION designation_scope_items_guard()
RETURNS trigger AS $$
DECLARE
    parent_status text;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        RAISE EXCEPTION 'A designation''s scope cannot be changed or removed' USING ERRCODE = 'restrict_violation';
    END IF;
    SELECT "status" INTO parent_status FROM "designations" WHERE "id" = NEW."designationId" FOR SHARE;
    IF parent_status IS DISTINCT FROM 'PENDING' THEN
        RAISE EXCEPTION 'The scope of designation % cannot be added to once it is %', NEW."designationId", parent_status USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER designation_scope_items_guard
BEFORE INSERT OR UPDATE OR DELETE ON "designation_scope_items"
FOR EACH ROW
EXECUTE FUNCTION designation_scope_items_guard();
