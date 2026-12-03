-- Additive: set-password tokens for sign-up.
-- CreateTable
CREATE TABLE "user_set_password_token" (
    "id" UUID NOT NULL,
    "createDateTime" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId" UUID NOT NULL,
    "tokenHash" VARCHAR(64) NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "linkContext" JSONB,

    CONSTRAINT "user_set_password_token_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_set_password_token_userId_key" ON "user_set_password_token"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "user_set_password_token_tokenHash_key" ON "user_set_password_token"("tokenHash");

-- AddForeignKey
ALTER TABLE "user_set_password_token" ADD CONSTRAINT "user_set_password_token_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
