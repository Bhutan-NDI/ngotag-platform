-- CreateTable
CREATE TABLE "adopted_credential_templates" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "designationId" UUID NOT NULL,
    "entityType" VARCHAR NOT NULL,
    "credentialTemplateId" TEXT NOT NULL,
    "vct" VARCHAR NOT NULL,
    "templateDefinition" JSONB NOT NULL,
    "adoptedBy" UUID NOT NULL,
    "adoptedAt" TIMESTAMPTZ(6) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "withdrawnBy" UUID,
    "withdrawnAt" TIMESTAMPTZ(6),

CONSTRAINT "adopted_credential_templates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "adopted_credential_templates_designationId_entityType_statu_idx" ON "adopted_credential_templates"("designationId", "entityType", "status");

-- CreateIndex
CREATE INDEX "adopted_credential_templates_credentialTemplateId_idx" ON "adopted_credential_templates"("credentialTemplateId");

-- AddForeignKey
ALTER TABLE "adopted_credential_templates" ADD CONSTRAINT "adopted_credential_templates_designationId_fkey" FOREIGN KEY ("designationId") REFERENCES "foundational_designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_credential_templates" ADD CONSTRAINT "adopted_credential_templates_credentialTemplateId_fkey" FOREIGN KEY ("credentialTemplateId") REFERENCES "credential_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_credential_templates" ADD CONSTRAINT "adopted_credential_templates_adoptedBy_fkey" FOREIGN KEY ("adoptedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "adopted_credential_templates" ADD CONSTRAINT "adopted_credential_templates_withdrawnBy_fkey" FOREIGN KEY ("withdrawnBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- The rules of EW-FLOW5-SD Annex A.6 for an adoption set row, which Prisma cannot express.
ALTER TABLE "adopted_credential_templates"
  ADD CONSTRAINT "adopted_credential_templates_status_check"
    CHECK (("status" = 'ACTIVE' AND "withdrawnBy" IS NULL AND "withdrawnAt" IS NULL)
           OR ("status" = 'WITHDRAWN' AND "withdrawnBy" IS NOT NULL AND "withdrawnAt" IS NOT NULL)),
  ADD CONSTRAINT "adopted_credential_templates_required_text_check"
    CHECK (btrim("entityType") <> '' AND btrim("vct") <> '');

CREATE UNIQUE INDEX "adopted_credential_templates_one_active"
  ON "adopted_credential_templates" ("designationId", "entityType") WHERE "status" = 'ACTIVE';

CREATE TRIGGER adopted_credential_templates_guard
BEFORE INSERT OR UPDATE OR DELETE ON "adopted_credential_templates"
FOR EACH ROW
EXECUTE FUNCTION adoption_records_guard('status', 'withdrawnBy', 'withdrawnAt', 'lastChangedDateTime', 'lastChangedBy');
