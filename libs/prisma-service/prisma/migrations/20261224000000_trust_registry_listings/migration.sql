-- EW-FLOW4-SD §7.3 (D30): the Trust Registry sync component's own record of each registry entry it writes or adopts
-- (trust_registry_listings), and of every caller relying on one (trust_registry_listing_claims). No caller holds
-- listing state of its own, so only the component can tell whether ending an entry would take it from a record that
-- still relies on it (§5.2).
--
-- The six listing columns ngotag-platform #196 added to foundational_designations are retired here, in two steps
-- (§7.3, Migration): schema.prisma marks them @ignore, which takes them out of the generated client without dropping
-- them, so a service still built on the #196 schema keeps reading designations. A later migration drops them, with
-- their checks and guard rules, once every such service has been released. Nothing writes them, so no data moves.

-- CreateTable
CREATE TABLE "trust_registry_listings" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "orgId" UUID NOT NULL,
    "publishingDid" VARCHAR NOT NULL,
    "entryId" INTEGER,
    "action" TEXT NOT NULL,
    "priorName" TEXT,
    "priorStatus" TEXT,
    "confirmedAt" TIMESTAMPTZ(6),
    "createUnansweredAt" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "endAction" TEXT,
    "endedAt" TIMESTAMPTZ(6),
    "heldAt" TIMESTAMPTZ(6),
    "endClosedBy" UUID,
    "endClosedReason" TEXT,

CONSTRAINT "trust_registry_listings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_registry_listing_claims" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" UUID NOT NULL,
    "lastChangedDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastChangedBy" UUID NOT NULL,
    "listingId" UUID NOT NULL,
    "callerKind" TEXT NOT NULL,
    "callerId" UUID NOT NULL,
    "releasedAt" TIMESTAMPTZ(6),
    "releaseReason" TEXT,

CONSTRAINT "trust_registry_listing_claims_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "trust_registry_listings_orgId_idx" ON "trust_registry_listings"("orgId");

-- CreateIndex
CREATE INDEX "trust_registry_listing_claims_listingId_idx" ON "trust_registry_listing_claims"("listingId");

-- AddForeignKey
ALTER TABLE "trust_registry_listings" ADD CONSTRAINT "trust_registry_listings_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_registry_listings" ADD CONSTRAINT "trust_registry_listings_endClosedBy_fkey" FOREIGN KEY ("endClosedBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_registry_listings" ADD CONSTRAINT "trust_registry_listings_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "organisation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_registry_listing_claims" ADD CONSTRAINT "trust_registry_listing_claims_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "trust_registry_listings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_registry_listing_claims" ADD CONSTRAINT "trust_registry_listing_claims_createdBy_fkey" FOREIGN KEY ("createdBy") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- The rules below are EW-FLOW4-SD §7.3's, as written there (docs PR #33 at 57975b9; `createUnansweredAt` as at 928c348). The service checks each first,
-- to answer with the right error path.
-- One open listing per DID, and one open claim per caller
CREATE UNIQUE INDEX "trust_registry_listings_one_open_per_did"
    ON "trust_registry_listings" ("publishingDid") WHERE "endedAt" IS NULL;
CREATE UNIQUE INDEX "trust_registry_listing_claims_one_open_per_caller"
    ON "trust_registry_listing_claims" ("callerKind", "callerId") WHERE "releasedAt" IS NULL;

ALTER TABLE "trust_registry_listings"
  -- A CASE, so a missing or unknown action fails rather than passing as NULL
  ADD CONSTRAINT "trust_registry_listings_action_check"
    CHECK (CASE "action"
             WHEN 'CREATE' THEN "priorName" IS NULL AND "priorStatus" IS NULL
             WHEN 'UPDATE' THEN "priorStatus" IS NOT NULL AND "createUnansweredAt" IS NULL
             ELSE false
           END),
  ADD CONSTRAINT "trust_registry_listings_attempts_check" CHECK ("attempts" >= 0),
  ADD CONSTRAINT "trust_registry_listings_end_check"
    CHECK (("endAction" IS NULL OR "endAction" IN ('UNDO', 'TERMINATE'))
           AND ("endedAt" IS NULL OR "endAction" IS NOT NULL)),
  -- Only an ending is held, and a held ending ends only when an administrator closes it, saying why
  ADD CONSTRAINT "trust_registry_listings_held_check"
    CHECK (("heldAt" IS NULL OR "endAction" IS NOT NULL)
           AND ("heldAt" IS NULL OR "endedAt" IS NULL OR "endClosedBy" IS NOT NULL)),
  ADD CONSTRAINT "trust_registry_listings_end_closed_check"
    CHECK (("endClosedBy" IS NULL AND "endClosedReason" IS NULL)
        OR ("endClosedBy" IS NOT NULL AND "endedAt" IS NOT NULL AND "heldAt" IS NOT NULL
            AND coalesce(btrim("endClosedReason"), '') <> ''));

ALTER TABLE "trust_registry_listing_claims"
  ADD CONSTRAINT "trust_registry_listing_claims_caller_kind_check"
    CHECK ("callerKind" IN ('DESIGNATION', 'ACCREDITATION')),
  ADD CONSTRAINT "trust_registry_listing_claims_release_check"
    CHECK (CASE WHEN "releasedAt" IS NULL THEN "releaseReason" IS NULL
                ELSE coalesce("releaseReason" IN ('NOT_ACTIVATED', 'DELISTED'), false)
           END);

-- What was recorded before the first write never changes; an ended listing does not change at all;
-- and an ending starts only when no claim on the listing is open (§5.2)
CREATE FUNCTION "trust_registry_listings_guard"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'trust_registry_listings rows are never deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."confirmedAt" IS NOT NULL OR NEW."endAction" IS NOT NULL OR NEW."endedAt" IS NOT NULL
       OR NEW."heldAt" IS NOT NULL OR NEW."endClosedBy" IS NOT NULL
       OR NEW."createUnansweredAt" IS NOT NULL THEN
      RAISE EXCEPTION 'a listing is created unconfirmed and open';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."endedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'an ended listing does not change';
  END IF;
  IF (NEW."id", NEW."createDateTime", NEW."createdBy", NEW."orgId", NEW."publishingDid",
      NEW."action", NEW."priorName", NEW."priorStatus")
     IS DISTINCT FROM (OLD."id", OLD."createDateTime", OLD."createdBy", OLD."orgId",
                       OLD."publishingDid", OLD."action", OLD."priorName", OLD."priorStatus") THEN
    RAISE EXCEPTION 'what was recorded before the first write is never overwritten';
  END IF;
  IF (OLD."entryId" IS NOT NULL AND NEW."entryId" IS DISTINCT FROM OLD."entryId")
     OR (OLD."confirmedAt" IS NOT NULL AND NEW."confirmedAt" IS DISTINCT FROM OLD."confirmedAt")
     OR (OLD."endAction" IS NOT NULL AND NEW."endAction" IS DISTINCT FROM OLD."endAction")
     OR (OLD."createUnansweredAt" IS NOT NULL
         AND NEW."createUnansweredAt" IS DISTINCT FROM OLD."createUnansweredAt") THEN
    RAISE EXCEPTION 'the entry id, confirmation, unanswered create and end action are set once';
  END IF;
  IF OLD."endAction" IS NULL AND NEW."endAction" IS NOT NULL
     AND EXISTS (SELECT 1 FROM "trust_registry_listing_claims" c
                  WHERE c."listingId" = NEW."id" AND c."releasedAt" IS NULL) THEN
    RAISE EXCEPTION 'an ending starts only when no claim on the listing is open';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "trust_registry_listings_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "trust_registry_listings" FOR EACH ROW
  EXECUTE FUNCTION "trust_registry_listings_guard"();

-- A listing is claimed only before its ending starts, and a claim changes only once, when it is
-- released. Every claim write locks its listing row, and a new claim or a release also updates it,
-- so a new claim and the start of an ending, or two releases, cannot pass each other at any
-- isolation level.
CREATE FUNCTION "trust_registry_listing_claims_guard"() RETURNS trigger AS $$
DECLARE
  listing_end text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'trust_registry_listing_claims rows are never deleted';
  END IF;
  SELECT l."endAction" INTO listing_end
    FROM "trust_registry_listings" l WHERE l."id" = NEW."listingId" FOR UPDATE;
  IF TG_OP = 'INSERT' THEN
    IF NEW."releasedAt" IS NOT NULL OR listing_end IS NOT NULL THEN
      RAISE EXCEPTION 'a listing is claimed only before its ending starts';
    END IF;
    UPDATE "trust_registry_listings" SET "lastChangedDateTime" = now()
     WHERE "id" = NEW."listingId";
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'releasedAt' - 'releaseReason' - 'lastChangedDateTime' - 'lastChangedBy')
     IS DISTINCT FROM (to_jsonb(OLD) - 'releasedAt' - 'releaseReason' - 'lastChangedDateTime'
                       - 'lastChangedBy')
     OR (OLD."releasedAt" IS NOT NULL
         AND (NEW."releasedAt", NEW."releaseReason")
             IS DISTINCT FROM (OLD."releasedAt", OLD."releaseReason")) THEN
    RAISE EXCEPTION 'a claim changes only once, when it is released';
  END IF;
  IF OLD."releasedAt" IS NULL AND NEW."releasedAt" IS NOT NULL THEN
    UPDATE "trust_registry_listings" SET "lastChangedDateTime" = now()
     WHERE "id" = NEW."listingId";
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE TRIGGER "trust_registry_listing_claims_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "trust_registry_listing_claims" FOR EACH ROW
  EXECUTE FUNCTION "trust_registry_listing_claims_guard"();
