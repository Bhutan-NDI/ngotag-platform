-- Flow 5 Part 1 — a Kind O FOUNDATIONAL_ISSUER invitation creates its designation (EW-FLOW5-SD §3.1), so
-- organisation_invitations.designationId now references the designation register (FLOW-ONB-02 Annex C.4:
-- "no foreign key until the designation table exists").
--
-- The designations table is new in 20261210010000_designations, so no existing invitation can name a real
-- designation: any value already stored was supplied by a caller and points at nothing. It is cleared, or
-- the foreign key could not be added.
UPDATE "organisation_invitations" SET "designationId" = NULL WHERE "designationId" IS NOT NULL;

-- RESTRICT, as every other key on both tables: neither record is ever deleted.
ALTER TABLE "organisation_invitations"
  ADD CONSTRAINT "organisation_invitations_designationId_fkey"
    FOREIGN KEY ("designationId") REFERENCES "foundational_designations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- One invitation per designation: the invitation's approval, acceptance and end are the designation's.
CREATE UNIQUE INDEX "organisation_invitations_designationId_key"
    ON "organisation_invitations"("designationId");
