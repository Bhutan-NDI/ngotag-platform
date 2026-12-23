-- FLOW-ORG-02 A1, A1a (EW-FLOW5-SD D24, Annex A.1): what a Kind E proposal names beyond Kind N's. The authority's
-- official, by email (officialEmail), lower-cased and trimmed, and by name (officialName, UX-EW-02 SCR-DSG-01), trimmed,
-- both fixed at the proposal; the OWNER invitation sent to them on approval (handoverInvitationId); and the approver's
-- latest question to the proposer and the reply (infoRequest...), as FLOW-ONB-02 C.1 has on the invitation, which
-- carries Kind N's questions instead.
ALTER TABLE "foundational_designations"
  ADD COLUMN "infoRequestedBy" UUID,
  ADD COLUMN "infoRequestedAt" TIMESTAMPTZ(6),
  ADD COLUMN "infoRequest" TEXT,
  ADD COLUMN "infoRespondedAt" TIMESTAMPTZ(6),
  ADD COLUMN "infoResponse" TEXT,
  ADD COLUMN "officialEmail" VARCHAR(500),
  ADD COLUMN "officialName" VARCHAR(500),
  ADD COLUMN "handoverInvitationId" UUID;

-- A.5: RESTRICT, as every user column here; the handover invitation is the one exception, because the platform deletes
-- org_invitations rows with their organisation or user, and the handover is also in the audit log
ALTER TABLE "foundational_designations" ADD CONSTRAINT "foundational_designations_infoRequestedBy_fkey" FOREIGN KEY ("infoRequestedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "foundational_designations" ADD CONSTRAINT "foundational_designations_handoverInvitationId_fkey" FOREIGN KEY ("handoverInvitationId") REFERENCES "org_invitations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "foundational_designations"
  -- D24: Kind E names its official (its organisation: kind_org_check); Kind N doesn't, and asks on its invitation
  ADD CONSTRAINT "foundational_designations_kind_fields_check"
    CHECK (("kind" = 'EXISTING_ORGANISATION' AND "officialEmail" IS NOT NULL AND "officialName" IS NOT NULL)
        OR ("kind" = 'NEW_ORGANISATION' AND "officialEmail" IS NULL AND "officialName" IS NULL AND "handoverInvitationId" IS NULL
            AND "infoRequestedBy" IS NULL AND "infoRespondedAt" IS NULL)),
  ADD CONSTRAINT "foundational_designations_email_normalised_check"
    CHECK ("officialEmail" IS NULL OR ("officialEmail" <> '' AND "officialEmail" = lower(btrim("officialEmail")))),
  ADD CONSTRAINT "foundational_designations_name_trimmed_check"
    CHECK ("officialName" IS NULL OR ("officialName" <> '' AND "officialName" = btrim("officialName"))),
  -- A question names who asked, when and what; a reply answers a question; neither is blank
  ADD CONSTRAINT "foundational_designations_info_request_check"
    CHECK (("infoRequestedBy" IS NULL) = ("infoRequestedAt" IS NULL)
       AND ("infoRequestedBy" IS NULL) = ("infoRequest" IS NULL)
       AND ("infoRespondedAt" IS NULL) = ("infoResponse" IS NULL)
       AND ("infoRespondedAt" IS NULL OR "infoRequestedBy" IS NOT NULL)
       AND ("infoRequest" IS NULL OR btrim("infoRequest") <> '')
       AND ("infoResponse" IS NULL OR btrim("infoResponse") <> '')),
  -- S2: the one who asks is a would-be approver, never the proposer
  ADD CONSTRAINT "foundational_designations_info_requester_check"
    CHECK ("infoRequestedBy" IS NULL OR "infoRequestedBy" <> "createdBy");

-- The guard, as 20261216000000 left it, now also: refuses an insert that starts with a question or a handover recorded;
-- fixes the official at the proposal; ends questions at approval; records the handover invitation once, after approval,
-- while PENDING, and keeps it until the designation is WITHDRAWN; and lets a WITHDRAWN designation lose its handover
-- invitation to the platform's ON DELETE SET NULL (A3 revokes a pending one by deleting it, as Studio does).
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
        IF NEW."infoRequestedBy" IS NOT NULL OR NEW."infoRequestedAt" IS NOT NULL OR NEW."infoRequest" IS NOT NULL
           OR NEW."infoRespondedAt" IS NOT NULL OR NEW."infoResponse" IS NOT NULL OR NEW."handoverInvitationId" IS NOT NULL THEN
            RAISE EXCEPTION 'Designation % cannot start with a question or a handover recorded', NEW."id" USING ERRCODE = 'restrict_violation';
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
        -- A.5: the platform deletes org_invitations rows with their organisation or user; ON DELETE SET NULL follows
        IF OLD."handoverInvitationId" IS NOT NULL AND NEW."handoverInvitationId" IS NULL
           AND (to_jsonb(NEW) - 'handoverInvitationId') IS NOT DISTINCT FROM (to_jsonb(OLD) - 'handoverInvitationId') THEN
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
       OR NEW."officialEmail" IS DISTINCT FROM OLD."officialEmail"
       OR NEW."officialName" IS DISTINCT FROM OLD."officialName"
       OR (OLD."orgId" IS NOT NULL AND NEW."orgId" IS DISTINCT FROM OLD."orgId")
       OR (OLD."approvedBy" IS NOT NULL AND (NEW."approvedBy" IS DISTINCT FROM OLD."approvedBy" OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt"))
       OR (OLD."acceptedBy" IS NOT NULL AND (NEW."acceptedBy" IS DISTINCT FROM OLD."acceptedBy" OR NEW."acceptedAt" IS DISTINCT FROM OLD."acceptedAt")) THEN
        RAISE EXCEPTION 'Designation %: who proposed, approved and accepted it, its kind, holder type, organisation, legal basis and official cannot be changed', OLD."id" USING ERRCODE = 'restrict_violation';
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

    -- A1: the approver's question and the proposer's reply belong to the decision, and end with it
    IF OLD."approvedBy" IS NOT NULL
       AND (NEW."infoRequestedBy" IS DISTINCT FROM OLD."infoRequestedBy"
            OR NEW."infoRequestedAt" IS DISTINCT FROM OLD."infoRequestedAt"
            OR NEW."infoRequest" IS DISTINCT FROM OLD."infoRequest"
            OR NEW."infoRespondedAt" IS DISTINCT FROM OLD."infoRespondedAt"
            OR NEW."infoResponse" IS DISTINCT FROM OLD."infoResponse") THEN
        RAISE EXCEPTION 'Designation %: questions on a designation end at its approval', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;

    -- A1a: the OWNER invitation is sent once, after approval, while PENDING, and stays linked: only A3 revokes it, after
    -- the withdrawal above has let it go
    IF OLD."handoverInvitationId" IS NOT NULL AND NEW."handoverInvitationId" IS DISTINCT FROM OLD."handoverInvitationId" THEN
        RAISE EXCEPTION 'Designation %: its handover invitation is set once', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;
    IF OLD."handoverInvitationId" IS NULL AND NEW."handoverInvitationId" IS NOT NULL
       AND NOT (OLD."status" = 'PENDING' AND NEW."status" = 'PENDING' AND NEW."approvedBy" IS NOT NULL) THEN
        RAISE EXCEPTION 'Designation %: a handover invitation is recorded only once it is approved, while PENDING', OLD."id" USING ERRCODE = 'restrict_violation';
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
