-- CreateTable
CREATE TABLE "used_signup_tokens" (
    "jti" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "used_signup_tokens_pkey" PRIMARY KEY ("jti")
);

-- CreateIndex
CREATE INDEX "used_signup_tokens_expiresAt_idx" ON "used_signup_tokens"("expiresAt");
