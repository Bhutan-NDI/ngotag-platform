-- Add-only, hash-chained audit store. No foreign keys: deleting a user or organisation must not remove rows.
CREATE TABLE "audit_event" (
    "id" UUID NOT NULL,
    "principalType" VARCHAR(32) NOT NULL,
    "principalId" UUID NOT NULL,
    "seq" BIGINT NOT NULL,
    "prevHash" CHAR(64) NOT NULL,
    "rowHash" CHAR(64) NOT NULL,
    "hashVersion" SMALLINT NOT NULL DEFAULT 1,
    "actorType" VARCHAR(32) NOT NULL,
    "actorId" UUID,
    "action" VARCHAR(100) NOT NULL,
    "subjectType" VARCHAR(64),
    "subjectId" VARCHAR(64),
    "detail" JSONB,
    "occurredAt" TIMESTAMPTZ(3) NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_event_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "audit_event_seq_positive" CHECK ("seq" >= 1)
);

CREATE UNIQUE INDEX "audit_event_principalType_principalId_seq_key" ON "audit_event"("principalType", "principalId", "seq");

CREATE INDEX "audit_event_principalType_principalId_occurredAt_idx" ON "audit_event"("principalType", "principalId", "occurredAt");

CREATE FUNCTION "audit_event_reject_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_event is add-only: % is not allowed', TG_OP;
END;
$$;

CREATE TRIGGER "audit_event_no_update_delete" BEFORE UPDATE OR DELETE ON "audit_event"
    FOR EACH ROW EXECUTE FUNCTION "audit_event_reject_change"();

CREATE TRIGGER "audit_event_no_truncate" BEFORE TRUNCATE ON "audit_event"
    FOR EACH STATEMENT EXECUTE FUNCTION "audit_event_reject_change"();

-- The role the app connects as must not own this table, or it can disable the triggers: a separate migration
-- role should own it and grant the app SELECT and INSERT only.
