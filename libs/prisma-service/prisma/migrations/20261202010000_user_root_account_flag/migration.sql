-- No account is marked here: an operator marks the root account by user ID in each environment.
ALTER TABLE "user" ADD COLUMN "isRootAccount" BOOLEAN NOT NULL DEFAULT false;

CREATE UNIQUE INDEX "user_one_root_account_unique" ON "user" ("isRootAccount") WHERE "isRootAccount";
