import { Router, Response } from "express";
import { z } from "zod";
import { createHash, randomBytes } from "node:crypto";
import type { User } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { badRequest, conflict, forbidden, unauthorized } from "../../lib/errors";
import { requireAuth } from "../../middleware/auth";
import { validate } from "../../middleware/validate";
import { apiLimiter } from "../../middleware/errorHandler";
import { normalizeIndianMobile } from "../otp/msg91";
import { consumeOtpGrant, issueOtpGrant, otpEnabled, otpReady, requireOtp, sendOtp, verifyOtp } from "../otp/otp.service";
import * as auth from "./auth.service";

const phoneSchema = z.string().min(10).max(24);
const emailSchema = z.string().email().max(254);
const passwordSchema = z.string().min(8).max(128);
const proofSchema = z.object({ challengeId: z.string().uuid(), code: z.string().regex(/^\d{6}$/) });
const grantSchema = z.string().regex(/^[a-f0-9]{64}$/);
const mobile = (input: string) => {
  const phone = normalizeIndianMobile(input);
  if (!phone) throw badRequest("Enter a valid Indian mobile number.");
  return phone;
};
const customer = (roles: string[]) => roles.includes("CUSTOMER") && !roles.includes("ADMIN");
const getRoles = (user: { roles: { role: { name: string } }[] }) => user.roles.map(r => r.role.name);
const passwordFingerprint = (hash: string) => createHash("sha256").update(hash).digest("hex");
const credentialContext = (user: Pick<User, "id" | "passwordHash">) => user.id + ":" + passwordFingerprint(user.passwordHash);
const uniqueFailure = (err: unknown) => (err as { code?: string })?.code === "P2002";

export const mountOtpAuth = (
  router: Router,
  setRefresh: (res: Response, token: string) => void,
  publicUser: (user: User, roles: string[]) => unknown,
) => {
  const session = async (res: Response, user: User, status = 200) => {
    // Re-check active account and current role instead of trusting a challenge's past role.
    const current = await prisma.user.findUnique({
      where: { id: user.id }, include: { roles: { include: { role: true } } },
    });
    if (!current || !current.isActive || !customer(getRoles(current))) throw forbidden("This customer account is unavailable.");
    const tokens = await auth.issueTokens(current.id, getRoles(current), true);
    setRefresh(res, tokens.refreshToken);
    res.status(status).json({ data: { accessToken: tokens.accessToken, user: publicUser(current, getRoles(current)) } });
  };
  router.get("/methods", (_req, res) => {
    res.set("Cache-Control", "no-store").json({ data: { otpEnabled: otpEnabled(), otpReady: otpReady() } });
  });

  router.post("/otp/mobile/start", apiLimiter(60 * 60_000, 15),
    validate({ body: z.object({ phone: phoneSchema }) }), async (req, res) => {
      const phone = mobile(req.body.phone);
      res.json({ data: await sendOtp("MOBILE_AUTH", phone) });
    });

  router.post("/otp/mobile/verify", apiLimiter(10 * 60_000, 30),
    validate({ body: proofSchema }), async (req, res) => {
      const proof = await verifyOtp("MOBILE_AUTH", req.body.challengeId, req.body.code);
      const user = await prisma.user.findUnique({ where: { verifiedPhone: proof.subject } });
      if (user) {
        await session(res, user);
        return;
      }
      // Never automatically link an existing account using its unverified contact phone.
      res.json({ data: { registrationRequired: true, signupToken: await issueOtpGrant("MOBILE_SIGNUP", proof.subject) } });
    });

  router.post("/otp/mobile/register", apiLimiter(60 * 60_000, 10),
    validate({ body: z.object({ signupToken: grantSchema, name: z.string().trim().min(1).max(80) }) }),
    async (req, res) => {
      requireOtp();
      const passwordHash = await auth.hashPassword(randomBytes(48).toString("hex"));
      let user: User;
      try {
        user = await prisma.$transaction(async tx => {
          const grant = await consumeOtpGrant(tx, "MOBILE_SIGNUP", req.body.signupToken);
          return tx.user.create({
            data: {
              email: null, passwordHash, firstName: req.body.name, lastName: "",
              phone: grant.subject, verifiedPhone: grant.subject, phoneVerifiedAt: new Date(),
              roles: { create: { role: { connectOrCreate: { where: { name: "CUSTOMER" }, create: { name: "CUSTOMER" } } } } },
            },
          });
        });
      } catch (err) {
        if (uniqueFailure(err)) throw conflict("PHONE_TAKEN", "This mobile number is already registered. Please sign in again.");
        throw err;
      }
      await session(res, user, 201);
    });

  router.post("/otp/email/login/start", apiLimiter(10 * 60_000, 10),
    validate({ body: z.object({ email: emailSchema, password: passwordSchema }) }), async (req, res) => {
      requireOtp();
      const user = await auth.login(req.body.email, req.body.password);
      if (!user.email || !customer(getRoles(user))) throw unauthorized("Use the administrator sign-in for admin accounts.");
      res.json({ data: await sendOtp("EMAIL_LOGIN", user.email, credentialContext(user)) });
    });

  router.post("/otp/email/login/verify", apiLimiter(10 * 60_000, 30),
    validate({ body: proofSchema }), async (req, res) => {
      const proof = await verifyOtp("EMAIL_LOGIN", req.body.challengeId, req.body.code);
      const user = await prisma.user.findUnique({ where: { email: proof.subject } });
      if (!user || !user.isActive || credentialContext(user) !== proof.context) throw unauthorized("Please sign in again.");
      await prisma.user.updateMany({ where: { id: user.id, email: proof.subject, emailVerifiedAt: null }, data: { emailVerifiedAt: new Date() } });
      await session(res, user);
    });

  router.post("/otp/email/register/start", apiLimiter(60 * 60_000, 10),
    validate({ body: z.object({ email: emailSchema }) }), async (req, res) => {
      requireOtp();
      const email = req.body.email.toLowerCase();
      if (await prisma.user.findUnique({ where: { email } })) throw conflict("EMAIL_TAKEN", "An account with this email already exists.");
      res.json({ data: await sendOtp("EMAIL_REGISTER", email) });
    });

  router.post("/otp/email/register/verify", apiLimiter(10 * 60_000, 30),
    validate({ body: proofSchema.extend({ password: passwordSchema, firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80) }) }),
    async (req, res) => {
      const proof = await verifyOtp("EMAIL_REGISTER", req.body.challengeId, req.body.code);
      try {
        const user = await auth.register({
          email: proof.subject, password: req.body.password, firstName: req.body.firstName,
          lastName: req.body.lastName, emailVerified: true,
        });
        await session(res, user, 201);
      } catch (err) {
        if (uniqueFailure(err)) throw conflict("EMAIL_TAKEN", "An account with this email already exists.");
        throw err;
      }
    });

  // Existing email accounts can add a verified mobile sign-in method after
  // authenticating with email/password + email OTP. An unverified contact
  // phone is never automatically used for authentication.
  router.post("/otp/mobile/link/start", requireAuth, apiLimiter(60 * 60_000, 10),
    validate({ body: z.object({ phone: phoneSchema }) }), async (req, res) => {
      requireOtp();
      const user = await prisma.user.findUnique({ where: { id: req.user!.sub }, include: { roles: { include: { role: true } } } });
      if (!user?.isActive || !customer(getRoles(user))) throw forbidden();
      const phone = mobile(req.body.phone);
      if (user.verifiedPhone) throw conflict("PHONE_ALREADY_LINKED", "A mobile sign-in number is already linked.");
      if (await prisma.user.findUnique({ where: { verifiedPhone: phone } })) throw conflict("PHONE_TAKEN", "This mobile number is already registered.");
      res.json({ data: await sendOtp("MOBILE_LINK", phone, user.id) });
    });
  router.post("/otp/mobile/link/verify", requireAuth, apiLimiter(10 * 60_000, 30),
    validate({ body: proofSchema }), async (req, res) => {
      const proof = await verifyOtp("MOBILE_LINK", req.body.challengeId, req.body.code);
      if (proof.context !== req.user!.sub) throw unauthorized();
      try {
        const result = await prisma.user.updateMany({
          where: { id: req.user!.sub, isActive: true, verifiedPhone: null, roles: { some: { role: { name: "CUSTOMER" } }, none: { role: { name: "ADMIN" } } } },
          data: { verifiedPhone: proof.subject, phoneVerifiedAt: new Date(), phone: proof.subject },
        });
        if (result.count !== 1) throw conflict("PHONE_ALREADY_LINKED", "A mobile sign-in number is already linked or the account is unavailable.");
      } catch (err) {
        if (uniqueFailure(err)) throw conflict("PHONE_TAKEN", "This mobile number is already registered.");
        throw err;
      }
      res.json({ data: { verifiedPhone: proof.subject } });
    });
};
