-- Flow 1 Part 2 — identity anchor (ADR-001 Decisions 2, 3, 5, 6).
-- The anchor is HMAC-SHA256(K, CID) in hex; the CID itself is never stored.
-- All columns are nullable: existing and ordinary accounts stay unanchored (ADR-001 Decision 5).
ALTER TABLE "user" ADD COLUMN "identityAnchor" CHAR(64);
ALTER TABLE "user" ADD COLUMN "identityAnchorKeyVersion" VARCHAR(100);
ALTER TABLE "user" ADD COLUMN "verifiedName" VARCHAR(500);
ALTER TABLE "user" ADD COLUMN "identityAnchoredAt" TIMESTAMPTZ(6);

-- One account per citizen, one citizen per account. NULLs (unanchored accounts) do not collide.
CREATE UNIQUE INDEX "UQ_user_identity_anchor" ON "user"("identityAnchor");

-- An anchor is only meaningful with the key version it was computed under, and is always set
-- together with the verified name and time: all four columns are set, or none is.
ALTER TABLE "user" ADD CONSTRAINT "CK_user_identity_anchor_complete" CHECK (
    ("identityAnchor" IS NULL AND "identityAnchorKeyVersion" IS NULL AND "verifiedName" IS NULL AND "identityAnchoredAt" IS NULL)
    OR
    ("identityAnchor" IS NOT NULL AND "identityAnchorKeyVersion" IS NOT NULL AND "verifiedName" IS NOT NULL AND "identityAnchoredAt" IS NOT NULL)
);

-- Lowercase hex only, so the same anchor can never be stored in two spellings.
ALTER TABLE "user" ADD CONSTRAINT "CK_user_identity_anchor_hex" CHECK ("identityAnchor" ~ '^[0-9a-f]{64}$');
