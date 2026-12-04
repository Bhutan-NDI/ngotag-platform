-- Flow 1 Part 2 — "Confirm your identity" (ADR-001 Decision 5, UX-EW-01 SCR-ONB-06).
-- One row per scan: which proof request belongs to which account and sign-in session, and how it ended.
-- No CID, name or proof is stored here; a confirmed identity is written to user_identity_anchor.
CREATE TABLE "identity_confirmation_requests" (
    "id" UUID NOT NULL,
    -- Milliseconds, as a JavaScript Date holds them, so "created earlier" compares exactly in both.
    "createDateTime" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID NOT NULL,
    "sessionId" VARCHAR(255) NOT NULL,
    "threadId" VARCHAR(255) NOT NULL,
    -- SHA-256 (hex) of the single-use response_code from the NDI Hosted Verification page; never the code.
    "responseCodeHash" CHAR(64) NOT NULL,
    -- The agent's proof record, once the response_code has been exchanged.
    "proofRecordId" VARCHAR(255),
    "status" VARCHAR(30) NOT NULL DEFAULT 'WAITING',
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "completedAt" TIMESTAMPTZ(6),

    CONSTRAINT "identity_confirmation_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "CK_identity_confirmation_requests_status" CHECK ("status" IN (
        'WAITING', 'CHECKING', 'CONFIRMED', 'DECLINED', 'TIMED_OUT', 'ALREADY_USED', 'NOT_CITIZENSHIP_ID', 'FAILED', 'CANCELLED'
    ))
);

CREATE UNIQUE INDEX "identity_confirmation_requests_threadId_key" ON "identity_confirmation_requests"("threadId");
CREATE UNIQUE INDEX "identity_confirmation_requests_responseCodeHash_key" ON "identity_confirmation_requests"("responseCodeHash");
CREATE INDEX "identity_confirmation_requests_userId_createDateTime_idx" ON "identity_confirmation_requests"("userId", "createDateTime");

-- A deleted account takes its scans with it; they hold nothing else.
ALTER TABLE "identity_confirmation_requests" ADD CONSTRAINT "identity_confirmation_requests_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
