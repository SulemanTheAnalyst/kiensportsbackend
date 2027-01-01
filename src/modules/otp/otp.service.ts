import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { env } from "../../config/env";
import { ApiError, tooMany, unauthorized } from "../../lib/errors";
import { sendEmail } from "../email/email.service";
import { msg91Configured, sendMsg91Otp } from "./msg91";

export type OtpPurpose = "MOBILE_AUTH" | "MOBILE_LINK" | "EMAIL_LOGIN" | "EMAIL_REGISTER" | "CONNECT";
type Delivery = (subject: string, code: string) => Promise<boolean>;
const TTL = 5 * 60_000;
const RESEND = 60_000;
const HOUR = 60 * 60_000;
const MAX_SENDS = 5;
const MAX_ATTEMPTS = 5;

export const otpEnabled = () => env.AUTH_OTP_ENABLED === "true";
export const otpReady = () => Boolean(env.OTP_HMAC_SECRET && env.RESEND_API_KEY && msg91Configured());
const unavailable = () => new ApiError(503, "OTP_UNAVAILABLE", "Verification is temporarily unavailable. Please try again later.");
export const requireOtp = () => {
  if (!otpEnabled() || !otpReady()) throw unavailable();
};

const digest = (id: string, purpose: OtpPurpose, subject: string, context: string, code: string) =>
  createHmac("sha256", env.OTP_HMAC_SECRET).update(JSON.stringify([id, purpose, subject, context, code])).digest("hex");

const emailOtp: Delivery = async (to, code) => (await sendEmail({
  to, subject: "Your KIEN Sports verification code",
  text: `Your KIEN Sports verification code is ${code}. It expires in 5 minutes. Do not share it with anyone.`,
  html: `<p>Your KIEN Sports verification code is <strong>${code}</strong>.</p><p>It expires in 5 minutes. Do not share it with anyone.</p>`,
})).accepted;

// Explicit injection for integration tests; never exposes OTP via an HTTP endpoint.
let testDelivery: Delivery | undefined;
export const setOtpDeliveryForTests = (delivery?: Delivery) => {
  if (env.NODE_ENV !== "test") throw new Error("Test-only OTP delivery");
  testDelivery = delivery;
};
const lockSubject = async (tx: Prisma.TransactionClient, subject: string) => {
  await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${"kien-otp:" + subject}, 0))) AS subject_lock`;
};

export const sendOtp = async (purpose: OtpPurpose, subject: string, context = "") => {
  requireOtp();
  const id = randomUUID();
  const code = String(randomInt(100000, 1000000));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TTL);
  await prisma.$transaction(async tx => {
    await lockSubject(tx, subject);
    const recent = await tx.otpChallenge.findMany({
      where: { subject, createdAt: { gte: new Date(now.getTime() - HOUR) } },
      orderBy: { createdAt: "desc" }, select: { createdAt: true },
    });
    if (recent.length >= MAX_SENDS || (recent[0] && now.getTime() - recent[0].createdAt.getTime() < RESEND)) {
      throw tooMany("Please wait before requesting another verification code.");
    }
    // A resend supersedes only the same purpose and context; still share the send cap across purposes.
    await tx.otpChallenge.updateMany({
      where: { subject, purpose, context, consumedAt: null },
      data: { consumedAt: now },
    });
    await tx.otpChallenge.create({
      data: { id, purpose, subject, context, codeHash: digest(id, purpose, subject, context, code), expiresAt },
    });
  });
  let accepted = false;
  try {
    const deliver = env.NODE_ENV === "test" ? testDelivery : subject.startsWith("+91") ? sendMsg91Otp : emailOtp;
    accepted = deliver ? await deliver(subject, code) : false;
  } catch { /* never expose provider errors */ }
  if (!accepted) {
    await prisma.otpChallenge.update({ where: { id }, data: { consumedAt: new Date() } });
    throw unavailable();
  }
  await prisma.otpChallenge.update({ where: { id }, data: { sentAt: new Date() } });
  return { challengeId: id, expiresIn: TTL / 1000, resendAfter: RESEND / 1000 };
};

export const verifyOtp = async (purpose: OtpPurpose, id: string, code: string) => {
  requireOtp();
  const found = await prisma.otpChallenge.findUnique({ where: { id } });
  // A challenge ID for another purpose is never accepted or mutated.
  if (!found || found.purpose !== purpose) throw unauthorized("Invalid or expired verification code.");
  const verified = await prisma.$transaction(async tx => {
    await lockSubject(tx, found.subject);
    const row = await tx.otpChallenge.findUnique({ where: { id } });
    if (!row || row.purpose !== purpose || !row.sentAt || row.consumedAt ||
        row.expiresAt <= new Date() || row.attempts >= MAX_ATTEMPTS) return null;
    const expected = Buffer.from(digest(id, purpose, row.subject, row.context, code), "hex");
    const actual = Buffer.from(row.codeHash, "hex");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      await tx.otpChallenge.update({ where: { id }, data: { attempts: { increment: 1 } } });
      return null; // commit the failed attempt before throwing
    }
    await tx.otpChallenge.update({ where: { id }, data: { consumedAt: new Date() } });
    return { subject: row.subject, context: row.context };
  });
  if (!verified) throw unauthorized("Invalid or expired verification code.");
  return verified;
};

type GrantPurpose = "MOBILE_SIGNUP" | "CONNECT";
const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
export const issueOtpGrant = async (purpose: GrantPurpose, subject: string, context = "") => {
  const token = randomBytes(32).toString("hex");
  await prisma.otpGrant.create({
    data: { tokenHash: hashToken(token), purpose, subject, context, expiresAt: new Date(Date.now() + 15 * 60_000) },
  });
  return token;
};
export const readOtpGrant = async (purpose: GrantPurpose, token: string, tx: Prisma.TransactionClient = prisma) => {
  requireOtp();
  const grant = await tx.otpGrant.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!grant || grant.purpose !== purpose || grant.consumedAt || grant.expiresAt <= new Date())
    throw unauthorized("Verification has expired. Please start again.");
  return grant;
};
export const consumeOtpGrant = async (tx: Prisma.TransactionClient, purpose: GrantPurpose, token: string) => {
  const grant = await readOtpGrant(purpose, token, tx);
  const result = await tx.otpGrant.updateMany({
    where: { tokenHash: grant.tokenHash, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (result.count !== 1) throw unauthorized("Verification has expired. Please start again.");
  return grant;
};

// Retain at least one hour for rate-limiting; remove old challenges and expired proofs.
export const cleanupOtpData = async () => {
  await prisma.$transaction([
    prisma.otpChallenge.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 24 * HOUR) } } }),
    prisma.otpGrant.deleteMany({ where: { expiresAt: { lt: new Date() } } }),
  ]);
};
