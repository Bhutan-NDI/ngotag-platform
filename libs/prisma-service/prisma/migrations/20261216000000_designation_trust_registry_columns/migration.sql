-- FLOW-ORG-02 step 4a, E17, E20 (EW-FLOW5-SD Annex A.1): what the Trust Registry listing recorded on the designation.
-- trustRegistryAction is CREATE or UPDATE, written before 4a's first write and never overwritten; an UPDATE keeps the
-- entry's prior name and status so E20 can restore them. Attempts and the last error drive the retries and the alert
-- after the third failure, of 4a and of the E20 undo. trustRegistryUndoneAt is set once, when the undo completes.
ALTER TABLE "foundational_designations"
  ADD COLUMN "trustRegistryAction" TEXT,
  ADD COLUMN "trustRegistryPriorName" TEXT,
  ADD COLUMN "trustRegistryPriorStatus" TEXT,
  ADD COLUMN "trustRegistryAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "trustRegistryLastError" TEXT,
  ADD COLUMN "trustRegistryUndoneAt" TIMESTAMPTZ(6);

ALTER TABLE "foundational_designations"
  -- 4a, E20: an update records what it replaced; a create replaces nothing. A CASE, not ORs of comparisons: with no
  -- action, "trustRegistryAction" = 'UPDATE' is NULL, and a CHECK that comes out NULL passes.
  ADD CONSTRAINT "foundational_designations_trust_registry_check"
    CHECK (CASE "trustRegistryAction"
             WHEN 'CREATE' THEN "trustRegistryPriorName" IS NULL AND "trustRegistryPriorStatus" IS NULL
             WHEN 'UPDATE' THEN "trustRegistryPriorStatus" IS NOT NULL
             ELSE "trustRegistryAction" IS NULL AND "trustRegistryPriorName" IS NULL AND "trustRegistryPriorStatus" IS NULL
           END),
  -- E20: an undo ends a listing that never reached ACTIVE (activatedAt is set exactly when a designation was ACTIVE),
  -- and there is only something to undo once 4a recorded its action
  ADD CONSTRAINT "foundational_designations_trust_registry_undo_check"
    CHECK ("trustRegistryUndoneAt" IS NULL
           OR ("status" <> 'ACTIVE' AND "activatedAt" IS NULL AND "trustRegistryAction" IS NOT NULL)),
  ADD CONSTRAINT "foundational_designations_trust_registry_attempts_check"
    CHECK ("trustRegistryAttempts" >= 0);

-- The guard now also refuses an insert that starts with a listing recorded, records 4a's action only while PENDING and
-- never overwrites it, records the undo's completion once, and lets a WITHDRAWN designation change only in its undo's
-- progress (attempts, last error, completion), while that undo is outstanding (E20: "a write that lands after the
-- withdrawal is undone the same way ... its completion is recorded on the designation"). Only a designation that never
-- reached ACTIVE has an undo: one withdrawn after activation stays fixed.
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
        IF NEW."trustRegistryAction" IS NOT NULL OR NEW."trustRegistryPriorName" IS NOT NULL
           OR NEW."trustRegistryPriorStatus" IS NOT NULL OR NEW."trustRegistryAttempts" <> 0
           OR NEW."trustRegistryLastError" IS NOT NULL OR NEW."trustRegistryUndoneAt" IS NOT NULL THEN
            RAISE EXCEPTION 'Designation % cannot start with a Trust Registry listing recorded', NEW."id" USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Designation % is permanent evidence and cannot be deleted', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    IF OLD."status" = 'WITHDRAWN' THEN
        IF OLD."trustRegistryAction" IS NOT NULL AND OLD."trustRegistryUndoneAt" IS NULL AND OLD."activatedAt" IS NULL
           AND (to_jsonb(NEW) - ARRAY['trustRegistryAttempts', 'trustRegistryLastError', 'trustRegistryUndoneAt',
                                      'lastChangedDateTime', 'lastChangedBy'])
               IS NOT DISTINCT FROM
               (to_jsonb(OLD) - ARRAY['trustRegistryAttempts', 'trustRegistryLastError', 'trustRegistryUndoneAt',
                                      'lastChangedDateTime', 'lastChangedBy']) THEN
            RETURN NEW;
        END IF;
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

    -- 4a: what it is doing is recorded before its first write, while PENDING, and a retry reuses it
    IF OLD."trustRegistryAction" IS NOT NULL
       AND (NEW."trustRegistryAction" IS DISTINCT FROM OLD."trustRegistryAction"
            OR NEW."trustRegistryPriorName" IS DISTINCT FROM OLD."trustRegistryPriorName"
            OR NEW."trustRegistryPriorStatus" IS DISTINCT FROM OLD."trustRegistryPriorStatus") THEN
        RAISE EXCEPTION 'Designation %: what the Trust Registry listing recorded before its first write is never overwritten', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."trustRegistryAction" IS NULL AND NEW."trustRegistryAction" IS NOT NULL
       AND NOT (OLD."status" = 'PENDING' AND NEW."status" = 'PENDING') THEN
        RAISE EXCEPTION 'Designation %: the Trust Registry listing is recorded only while it is PENDING', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."trustRegistryUndoneAt" IS NOT NULL AND NEW."trustRegistryUndoneAt" IS DISTINCT FROM OLD."trustRegistryUndoneAt" THEN
        RAISE EXCEPTION 'Designation %: the undo of its Trust Registry listing is recorded once', OLD."id" USING ERRCODE = 'restrict_violation';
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
