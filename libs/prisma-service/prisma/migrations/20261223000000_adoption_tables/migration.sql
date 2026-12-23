-- CreateTable
CREATE TABLE "proof_request_drafts" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "designationId" UUID NOT NULL,
    "entityType" VARCHAR NOT NULL,
    "requestDefinition" JSONB NOT NULL,
    "purpose" TEXT NOT NULL,
    "agreementReference" TEXT NOT NULL,
    "reviewedBy" TEXT NOT NULL,
    "reviewedAt" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OFFERED',

CONSTRAINT "proof_request_drafts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "adopted_schemas" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "designationId" UUID NOT NULL,
    "entityType" VARCHAR NOT NULL,
    "schemaUrl" VARCHAR NOT NULL,
    "platformSchemaId" UUID NOT NULL,
    "adoptedBy" UUID NOT NULL,
    "adoptedAt" TIMESTAMPTZ(6) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "withdrawnBy" UUID,
    "withdrawnAt" TIMESTAMPTZ(6),

CONSTRAINT "adopted_schemas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "adopted_proof_requests" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "designationId" UUID NOT NULL,
    "entityType" VARCHAR NOT NULL,
    "version" INTEGER NOT NULL,
    "requestDefinition" JSONB NOT NULL,
    "purpose" TEXT NOT NULL,
    "draftId" UUID NOT NULL,
    "adoptedBy" UUID NOT NULL,
    "adoptedAt" TIMESTAMPTZ(6) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "withdrawnBy" UUID,
    "withdrawnAt" TIMESTAMPTZ(6),

CONSTRAINT "adopted_proof_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "adoption_authorisations" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "designationId" UUID NOT NULL,
    "entityType" VARCHAR NOT NULL,
    "principalUserId" UUID NOT NULL,
    "permittedPurpose" TEXT NOT NULL,
    "grantedBy" UUID NOT NULL,
    "grantedAt" TIMESTAMPTZ(6) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "withdrawnBy" UUID,
    "withdrawnAt" TIMESTAMPTZ(6),

CONSTRAINT "adoption_authorisations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "proof_request_drafts_designationId_entityType_status_idx" ON "proof_request_drafts"("designationId", "entityType", "status");

-- CreateIndex
CREATE INDEX "adopted_schemas_designationId_entityType_status_idx" ON "adopted_schemas"("designationId", "entityType", "status");

-- CreateIndex
CREATE INDEX "adopted_proof_requests_designationId_entityType_status_idx" ON "adopted_proof_requests"("designationId", "entityType", "status");

-- CreateIndex
CREATE UNIQUE INDEX "adopted_proof_requests_designationId_entityType_version_key" ON "adopted_proof_requests"("designationId", "entityType", "version");

-- CreateIndex
CREATE INDEX "adoption_authorisations_designationId_entityType_status_idx" ON "adoption_authorisations"("designationId", "entityType", "status");

-- AddForeignKey
ALTER TABLE "proof_request_drafts" ADD CONSTRAINT "proof_request_drafts_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "foundational_designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proof_request_drafts" ADD CONSTRAINT "proof_request_drafts_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_schemas" ADD CONSTRAINT "adopted_schemas_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "foundational_designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_schemas" ADD CONSTRAINT "adopted_schemas_platformSchemaId_fkey" FOREIGN KEY ("platformSchemaId") REFERENCES "schema"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_schemas" ADD CONSTRAINT "adopted_schemas_adoptedBy_fkey" FOREIGN KEY ("adoptedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_schemas" ADD CONSTRAINT "adopted_schemas_withdrawnBy_fkey" FOREIGN KEY ("withdrawnBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_proof_requests" ADD CONSTRAINT "adopted_proof_requests_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "foundational_designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_proof_requests" ADD CONSTRAINT "adopted_proof_requests_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "proof_request_drafts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_proof_requests" ADD CONSTRAINT "adopted_proof_requests_adoptedBy_fkey" FOREIGN KEY ("adoptedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_proof_requests" ADD CONSTRAINT "adopted_proof_requests_withdrawnBy_fkey" FOREIGN KEY ("withdrawnBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adoption_authorisations" ADD CONSTRAINT "adoption_authorisations_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "foundational_designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adoption_authorisations" ADD CONSTRAINT "adoption_authorisations_principalUserId_fkey" FOREIGN KEY ("principalUserId") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adoption_authorisations" ADD CONSTRAINT "adoption_authorisations_grantedBy_fkey" FOREIGN KEY ("grantedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adoption_authorisations" ADD CONSTRAINT "adoption_authorisations_withdrawnBy_fkey" FOREIGN KEY ("withdrawnBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- EW-FLOW5-SD Annex A.6, the rules Prisma cannot express.
ALTER TABLE "proof_request_drafts"
  ADD CONSTRAINT "proof_request_drafts_status_check"
    CHECK ("status" IN ('OFFERED', 'ADOPTED', 'SUPERSEDED')),
  ADD CONSTRAINT "proof_request_drafts_required_text_check"
    CHECK (btrim("entityType") <> '' AND btrim("purpose") <> ''
           AND btrim("agreementReference") <> '' AND btrim("reviewedBy") <> '');

ALTER TABLE "adopted_schemas"
  ADD CONSTRAINT "adopted_schemas_status_check"
    CHECK (("status" = 'ACTIVE' AND "withdrawnBy" IS NULL AND "withdrawnAt" IS NULL)
           OR ("status" = 'WITHDRAWN' AND "withdrawnBy" IS NOT NULL AND "withdrawnAt" IS NOT NULL)),
  ADD CONSTRAINT "adopted_schemas_required_text_check"
    CHECK (btrim("entityType") <> '' AND btrim("schemaUrl") <> '');

ALTER TABLE "adopted_proof_requests"
  ADD CONSTRAINT "adopted_proof_requests_status_check"
    CHECK (("status" = 'ACTIVE' AND "withdrawnBy" IS NULL AND "withdrawnAt" IS NULL)
           OR ("status" = 'WITHDRAWN' AND "withdrawnBy" IS NOT NULL AND "withdrawnAt" IS NOT NULL)),
  ADD CONSTRAINT "adopted_proof_requests_required_text_check"
    CHECK (btrim("entityType") <> '' AND btrim("purpose") <> ''),
  ADD CONSTRAINT "adopted_proof_requests_version_check"
    CHECK ("version" >= 1);

ALTER TABLE "adoption_authorisations"
  ADD CONSTRAINT "adoption_authorisations_status_check"
    CHECK (("status" = 'ACTIVE' AND "withdrawnBy" IS NULL AND "withdrawnAt" IS NULL)
           OR ("status" = 'WITHDRAWN' AND "withdrawnBy" IS NOT NULL AND "withdrawnAt" IS NOT NULL)),
  ADD CONSTRAINT "adoption_authorisations_required_text_check"
    CHECK (btrim("entityType") <> '' AND btrim("permittedPurpose") <> '');

CREATE UNIQUE INDEX "proof_request_drafts_one_offered"
  ON "proof_request_drafts" ("designationId", "entityType") WHERE "status" = 'OFFERED';
CREATE UNIQUE INDEX "adopted_schemas_one_active"
  ON "adopted_schemas" ("designationId", "entityType") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "adopted_proof_requests_one_active"
  ON "adopted_proof_requests" ("designationId", "entityType") WHERE "status" = 'ACTIVE';
CREATE UNIQUE INDEX "adoption_authorisations_one_active"
  ON "adoption_authorisations" ("designationId", "entityType") WHERE "status" = 'ACTIVE';

-- Rows are permanent: only the columns named on each trigger change, and a finished row does not change.
CREATE FUNCTION adoption_records_guard()
RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION '% rows are permanent evidence and cannot be deleted', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW."status" IN ('WITHDRAWN', 'ADOPTED', 'SUPERSEDED') THEN
            RAISE EXCEPTION 'A % row cannot start as %', TG_TABLE_NAME, NEW."status" USING ERRCODE = 'restrict_violation';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD."status" IN ('WITHDRAWN', 'ADOPTED', 'SUPERSEDED')
       AND (to_jsonb(NEW) - 'lastChangedDateTime' - 'lastChangedBy')
           IS DISTINCT FROM (to_jsonb(OLD) - 'lastChangedDateTime' - 'lastChangedBy') THEN
        RAISE EXCEPTION 'A % row that is % cannot change', TG_TABLE_NAME, OLD."status" USING ERRCODE = 'restrict_violation';
    END IF;
    IF (to_jsonb(NEW) - TG_ARGV) IS DISTINCT FROM (to_jsonb(OLD) - TG_ARGV) THEN
        RAISE EXCEPTION 'Only % may change on a % row', array_to_string(TG_ARGV, ', '), TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER proof_request_drafts_guard
BEFORE INSERT OR UPDATE OR DELETE ON "proof_request_drafts"
FOR EACH ROW
EXECUTE FUNCTION adoption_records_guard('status');

CREATE TRIGGER adopted_schemas_guard
BEFORE INSERT OR UPDATE OR DELETE ON "adopted_schemas"
FOR EACH ROW
EXECUTE FUNCTION adoption_records_guard('status', 'withdrawnBy', 'withdrawnAt', 'lastChangedDateTime', 'lastChangedBy');

CREATE TRIGGER adopted_proof_requests_guard
BEFORE INSERT OR UPDATE OR DELETE ON "adopted_proof_requests"
FOR EACH ROW
EXECUTE FUNCTION adoption_records_guard('status', 'withdrawnBy', 'withdrawnAt', 'lastChangedDateTime', 'lastChangedBy');

CREATE TRIGGER adoption_authorisations_guard
BEFORE INSERT OR UPDATE OR DELETE ON "adoption_authorisations"
FOR EACH ROW
EXECUTE FUNCTION adoption_records_guard('status', 'withdrawnBy', 'withdrawnAt', 'lastChangedDateTime', 'lastChangedBy');
