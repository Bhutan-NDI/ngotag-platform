-- Flow 1 Part 2 — identity anchor (ADR-001 Decisions 2, 3, 5, 6).
-- The anchor is HMAC-SHA256(K, CID), 32 bytes, computed inside the KMS; the CID itself is never stored.
-- Its own table (Tech Lead, 2 Dec): an account has at most one anchor, and an unanchored account has no row
-- (ADR-001 Decision 5). The uniqueness check across every active key version runs in the same transaction as
-- the insert, behind an advisory lock; the unique index below is the backstop within one key version.
CREATE TABLE "user_identity_anchor" (
    "userId" UUID NOT NULL,
    "anchor" BYTEA NOT NULL,
    "keyVersion" VARCHAR(100) NOT NULL,
    "verifiedName" VARCHAR(500) NOT NULL,
    "anchoredAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_identity_anchor_pkey" PRIMARY KEY ("userId"),
    -- HMAC-SHA256 output only.
    CONSTRAINT "CK_user_identity_anchor_length" CHECK (octet_length("anchor") = 32),
    CONSTRAINT "CK_user_identity_anchor_name" CHECK (length(btrim("verifiedName")) > 0)
);

-- One account per citizen under each key version.
CREATE UNIQUE INDEX "UQ_user_identity_anchor_key_anchor" ON "user_identity_anchor"("keyVersion", "anchor");

-- A deleted account takes its anchor with it.
ALTER TABLE "user_identity_anchor" ADD CONSTRAINT "user_identity_anchor_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
