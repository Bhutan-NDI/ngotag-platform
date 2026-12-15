-- D26: a designation names whose wallet it serves. Every designation is ORGANISATION for now; PERSON is unreachable
-- until a kind for it exists. NOT NULL DEFAULT so a NULL cannot slip past the check, the key or the exclusion.
ALTER TABLE "foundational_designations" ADD COLUMN "holderType" TEXT NOT NULL DEFAULT 'ORGANISATION';
ALTER TABLE "foundational_designation_scopes" ADD COLUMN "holderType" TEXT NOT NULL DEFAULT 'ORGANISATION';

CREATE UNIQUE INDEX "foundational_designations_id_holderType_key" ON "foundational_designations"("id", "holderType");

ALTER TABLE "foundational_designation_scopes" ADD CONSTRAINT "foundational_designation_scopes_designationId_holderType_fkey" FOREIGN KEY ("designationId", "holderType") REFERENCES "foundational_designations"("id", "holderType") ON DELETE RESTRICT ON UPDATE NO ACTION;

ALTER TABLE "foundational_designations"
  ADD CONSTRAINT "foundational_designations_holder_type_check"
    CHECK ("holderType" IN ('ORGANISATION', 'PERSON')
           AND ("kind" NOT IN ('NEW_ORGANISATION', 'EXISTING_ORGANISATION') OR "holderType" = 'ORGANISATION'));

-- D5, D26: one ACTIVE designation per holder type and entity type.
ALTER TABLE "foundational_designation_scopes" DROP CONSTRAINT "foundational_designation_scopes_one_active_per_entity_type";
ALTER TABLE "foundational_designation_scopes"
  ADD CONSTRAINT "foundational_designation_scopes_one_active_per_entity_type"
    EXCLUDE USING gist ("holderType" WITH =, "entityType" WITH =, "designationId" WITH <>) WHERE ("designationStatus" = 'ACTIVE');

-- The guard now also fixes holderType and createDateTime at the proposal, matches the incumbent on it, refuses a withdrawal or activation recorded on
-- an insert, and lets the withdrawal fields change only in the move to WITHDRAWN.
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
        IF NEW."withdrawnBy" IS NOT NULL OR NEW."withdrawnAt" IS NOT NULL OR NEW."withdrawReason" IS NOT NULL
           OR NEW."reason" IS NOT NULL OR NEW."effectiveTo" IS NOT NULL THEN
            RAISE EXCEPTION 'Designation % cannot start with a withdrawal recorded', NEW."id" USING ERRCODE = 'restrict_violation';
        END IF;
        IF NEW."publishingDid" IS NOT NULL OR NEW."didMethodAtActivation" IS NOT NULL OR NEW."trustRegistryEntryId" IS NOT NULL THEN
            RAISE EXCEPTION 'Designation % cannot start with activation recorded', NEW."id" USING ERRCODE = 'restrict_violation';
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
       OR NEW."createDateTime" IS DISTINCT FROM OLD."createDateTime"
       OR NEW."createdBy" IS DISTINCT FROM OLD."createdBy"
       OR NEW."kind" IS DISTINCT FROM OLD."kind"
       OR NEW."holderType" IS DISTINCT FROM OLD."holderType"
       OR NEW."legalBasis" IS DISTINCT FROM OLD."legalBasis"
       OR (OLD."orgId" IS NOT NULL AND NEW."orgId" IS DISTINCT FROM OLD."orgId")
       OR (OLD."approvedBy" IS NOT NULL AND (NEW."approvedBy" IS DISTINCT FROM OLD."approvedBy" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt"))
       OR (OLD."acceptedBy" IS NOT NULL AND (NEW."acceptedBy" IS DISTINCT FROM OLD."acceptedBy" OR NEW."acceptedAt" IS DISTINCT FROM OLD."acceptedAt")) THEN
        RAISE EXCEPTION 'Designation %: who proposed, approved and accepted it, its kind, holder type, organisation and legal basis cannot be changed', OLD."id" USING ERRCODE = 'restrict_violation';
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

    IF NEW."status" <> 'WITHDRAWN'
       AND (NEW."withdrawnBy" IS DISTINCT FROM OLD."withdrawnBy"
            OR NEW."withdrawnAt" IS DISTINCT FROM OLD."withdrawnAt"
            OR NEW."withdrawReason" IS DISTINCT FROM OLD."withdrawReason"
            OR NEW."reason" IS DISTINCT FROM OLD."reason"
            OR NEW."effectiveTo" IS DISTINCT FROM OLD."effectiveTo") THEN
        RAISE EXCEPTION 'Designation %: withdrawal fields are written only when it is withdrawn', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD."status" = 'PENDING' AND NEW."status" = 'ACTIVE' THEN
        IF NOT EXISTS (SELECT 1 FROM "foundational_designation_scopes" WHERE "designationId" = NEW."id") THEN
            RAISE EXCEPTION 'Designation % has no scope and cannot be activated', NEW."id" USING ERRCODE = 'restrict_violation';
        END IF;
        FOR scope_type IN
            SELECT DISTINCT "entityType" FROM "foundational_designation_scopes" WHERE "designationId" = NEW."id" ORDER BY 1
        LOOP
            PERFORM pg_advisory_xact_lock(hashtextextended('designation_active:' || NEW."holderType" || ':' || scope_type, 0));
        END LOOP;
        SELECT d."id", s."entityType" INTO incumbent_id, incumbent_type
        FROM "foundational_designations" d
        JOIN "foundational_designation_scopes" s ON s."designationId" = d."id"
        WHERE d."status" = 'ACTIVE' AND d."id" <> NEW."id" AND d."holderType" = NEW."holderType"
          AND s."entityType" IN (SELECT "entityType" FROM "foundational_designation_scopes" WHERE "designationId" = NEW."id")
        ORDER BY d."id" LIMIT 1;
        IF incumbent_id IS NOT NULL THEN
            RAISE EXCEPTION 'Designation % is already ACTIVE for entity type %', incumbent_id, incumbent_type USING ERRCODE = 'restrict_violation';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
