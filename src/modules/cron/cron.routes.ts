import { Router } from "express";
import { timingSafeEqual } from "node:crypto";
import { env } from "../../config/env";
import { flushOutbox } from "../notifications/notifications";

export const cronRouter = Router();

cronRouter.post("/notifications/flush", async (req, res, next) => {
  try {
    if (!env.CRON_SECRET) {
      return res.status(503).json({
        error: "Cron endpoint is not configured",
      });
    }

    const authorization = req.get("authorization") ?? "";
    const suppliedSecret = authorization.startsWith("Bearer ")
      ? authorization.slice(7)
      : "";

    const expected = Buffer.from(env.CRON_SECRET);
    const supplied = Buffer.from(suppliedSecret);

    const authorized =
      supplied.length === expected.length &&
      timingSafeEqual(supplied, expected);

    if (!authorized) {
      return res.status(401).json({
        error: "Unauthorized",
      });
    }

    await flushOutbox();

    return res.json({
      data: {
        status: "COMPLETED",
        job: "NOTIFICATION_OUTBOX",
      },
    });
  } catch (error) {
    next(error);
  }
});
