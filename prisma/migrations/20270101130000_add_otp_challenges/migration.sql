-- Phone-only customers have no email login identity until separately verified.
ALTER TABLE "User" ALTER COLUMN "email" DROP NOT NULL;
-- Legacy contact numbers are not verified identities.
ALTER TABLE "User" ADD COLUMN "verifiedPhone" TEXT, ADD COLUMN "phoneVerifiedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "User_verifiedPhone_key" ON "User"("verifiedPhone");

CREATE TABLE "OtpChallenge" (
  "id" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "context" TEXT NOT NULL,
  "codeHash" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "sentAt" TIMESTAMP(3),
  "consumedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OtpChallenge_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OtpChallenge_subject_createdAt_idx" ON "OtpChallenge"("subject", "createdAt");
CREATE INDEX "OtpChallenge_expiresAt_idx" ON "OtpChallenge"("expiresAt");
CREATE TABLE "OtpGrant" (
  "tokenHash" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "context" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OtpGrant_pkey" PRIMARY KEY ("tokenHash")
);
CREATE INDEX "OtpGrant_expiresAt_idx" ON "OtpGrant"("expiresAt");
ALTER TABLE "RefreshToken" ADD COLUMN "customerOtpOnly" BOOLEAN NOT NULL DEFAULT false;
