-- Protected organisations (the platform admin organisation, the Studio verifier) can't be renamed, deleted or unprotected, and their names are reserved.
ALTER TABLE "organisation" ADD COLUMN "isProtected" BOOLEAN NOT NULL DEFAULT false;

UPDATE "organisation" SET "isProtected" = true WHERE "name" = 'Platform-admin';

-- The platform finds its admin organisation by this exact name (CommonConstants.PLATFORM_ADMIN_ORG), so only one may exist.
CREATE UNIQUE INDEX "organisation_one_platform_admin_unique" ON "organisation" ("name") WHERE "name" = 'Platform-admin';

-- Folds case, spacing, punctuation and the look-alikes 0/o and 1/i/l, so near-copies of a reserved name compare equal.
CREATE OR REPLACE FUNCTION organisation_name_key(name text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
    SELECT translate(regexp_replace(lower(name), '[^[:alnum:]]', '', 'g'), '01i', 'oll')
$$;

CREATE INDEX "organisation_protected_name_key" ON "organisation" (organisation_name_key("name")) WHERE "isProtected";

CREATE OR REPLACE FUNCTION protect_organisation()
RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Organisation % is protected and cannot be deleted', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."name" IS DISTINCT FROM OLD."name" THEN
        RAISE EXCEPTION 'Organisation % is protected and cannot be renamed', OLD."id" USING ERRCODE = 'restrict_violation';
    END IF;
    RAISE EXCEPTION 'Organisation % is protected and its protection cannot be removed', OLD."id" USING ERRCODE = 'restrict_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER protect_organisation_delete
BEFORE DELETE ON "organisation"
FOR EACH ROW
WHEN (OLD."isProtected")
EXECUTE FUNCTION protect_organisation();

CREATE TRIGGER protect_organisation_update
BEFORE UPDATE OF "name", "isProtected" ON "organisation"
FOR EACH ROW
WHEN (OLD."isProtected" AND (NEW."name" IS DISTINCT FROM OLD."name" OR NOT NEW."isProtected"))
EXECUTE FUNCTION protect_organisation();

-- Checked on name changes and on protecting, so organisations that already exist keep working until renamed.
CREATE OR REPLACE FUNCTION reserve_protected_organisation_names()
RETURNS trigger AS $$
BEGIN
    IF NEW."name" IS NULL
        OR (TG_OP = 'UPDATE' AND NEW."name" IS NOT DISTINCT FROM OLD."name" AND NEW."isProtected" = OLD."isProtected") THEN
        RETURN NEW;
    END IF;
    IF EXISTS (
        SELECT 1 FROM "organisation" o
        WHERE o."id" <> NEW."id"
          AND (o."isProtected" OR NEW."isProtected")
          AND organisation_name_key(o."name") = organisation_name_key(NEW."name")
    ) THEN
        RAISE EXCEPTION 'The organisation name "%" is reserved or too close to a reserved name', NEW."name" USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER reserve_protected_organisation_names
BEFORE INSERT OR UPDATE OF "name", "isProtected" ON "organisation"
FOR EACH ROW
EXECUTE FUNCTION reserve_protected_organisation_names();
