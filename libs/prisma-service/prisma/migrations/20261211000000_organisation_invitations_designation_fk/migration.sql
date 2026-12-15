-- Flow 5 Part 1 — a Kind O FOUNDATIONAL_ISSUER invitation creates its designation (EW-FLOW5-SD §3.1).
-- 20261210010000_designations adds organisation_invitations_designationId_fkey NOT VALID, so rows already
-- stored are not checked against it.
--
-- The designations table is new in that migration, so no existing invitation can name a real designation:
-- any value already stored was supplied by a caller and points at nothing. It is cleared, and the key is then
-- validated, so every row, old or new, names a real designation or none.
UPDATE "organisation_invitations" SET "designationId" = NULL WHERE "designationId" IS NOT NULL;

ALTER TABLE "organisation_invitations" VALIDATE CONSTRAINT "organisation_invitations_designationId_fkey";

-- One invitation per designation: the invitation's approval, acceptance and end are the designation's.
CREATE UNIQUE INDEX "organisation_invitations_designationId_key"
    ON "organisation_invitations"("designationId");
