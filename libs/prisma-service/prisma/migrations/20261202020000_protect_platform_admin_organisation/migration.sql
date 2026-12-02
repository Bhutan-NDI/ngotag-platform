-- The platform finds its admin organisation by this exact name (CommonConstants.PLATFORM_ADMIN_ORG), so it must stay unique and fixed.
CREATE UNIQUE INDEX "organisation_one_platform_admin_unique" ON "organisation" ("name") WHERE "name" = 'Platform-admin';

CREATE OR REPLACE FUNCTION protect_platform_admin_organisation()
RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'The platform admin organisation cannot be deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    RAISE EXCEPTION 'The platform admin organisation cannot be renamed' USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER protect_platform_admin_organisation_delete
BEFORE DELETE ON "organisation"
FOR EACH ROW
WHEN (OLD."name" = 'Platform-admin')
EXECUTE FUNCTION protect_platform_admin_organisation();

CREATE TRIGGER protect_platform_admin_organisation_rename
BEFORE UPDATE OF "name" ON "organisation"
FOR EACH ROW
WHEN (OLD."name" = 'Platform-admin' AND NEW."name" IS DISTINCT FROM OLD."name")
EXECUTE FUNCTION protect_platform_admin_organisation();
