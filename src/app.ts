import express, { Express } from "express";
import helmet from "helmet";
import cors from "cors";
import cookieParser from "cookie-parser";
import { env } from "./config/env";
import {
  apiLimiter,
  errorHandler,
  notFoundHandler,
} from "./middleware/errorHandler";
import { requestTiming } from "./middleware/requestTiming";
import { catalogRouter } from "./modules/catalog/catalog.routes";
import { authRouter } from "./modules/auth/auth.routes";
import { connectRouter } from "./modules/reviews/connect.routes";
import { otpEnabled, otpReady } from "./modules/otp/otp.service";
import { accountRouter } from "./modules/account/account.routes";
import { cartRouter } from "./modules/cart/cart.routes";
import {
  orderRouter,
  paymentWebhookRouter,
} from "./modules/payment/payment.routes";
import {
  shippingRouter,
  adminShippingRouter,
} from "./modules/shipping/shipping.routes";
import {
  returnsRouter,
  adminReturnsRouter,
} from "./modules/returns/returns.routes";
import {
  reviewsRouter,
  adminReviewsRouter,
} from "./modules/reviews/reviews.routes";
import {
  newsletterRouter,
  adminNewsletterRouter,
} from "./modules/newsletter/newsletter.routes";
import {
  contactRouter,
  adminContactRouter,
} from "./modules/contact/contact.routes";
import { adminRouter } from "./modules/admin/admin.routes";
import { adminCouponRouter } from "./modules/coupon/admin.coupon.routes";
import { adminSettingsRouter } from "./modules/settings/admin.settings.routes";
import { couponRouter } from "./modules/coupon/coupon.routes";
import { adminInvoiceRouter } from "./modules/invoice/invoice.routes";
import { adminReportsRouter } from "./modules/admin/admin.reports.routes";
import { adminCatalogRouter } from "./modules/admin/admin.catalog.routes";
import { adminImagesRouter } from "./modules/admin/admin.images.routes";
import { imageStorageConfigured } from "./modules/admin/image.storage";
import { resendInboundRouter } from "./modules/email/inbound.routes";
import { emailStatus } from "./modules/email/email.config";
import { cronRouter } from "./modules/cron/cron.routes";
import { shiprocketWebhookRouter } from "./modules/shipping/shiprocket.webhook";

export const createApp = (): Express => {
  const app = express();

  app.set("trust proxy", 1); // behind a reverse proxy in production

  // Security headers
  app.use(helmet());

  // CORS: strict allow-list of the KIEN frontend origins.
  app.use(
    cors({
      origin: env.CORS_ORIGIN.split(",").map((o) => o.trim()),
      credentials: true,
      methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
      maxAge: 600,
    }),
  );

  // All JSON bodies are captured raw first: payment webhook signature
  // verification needs the exact bytes.
  app.use(
    express.json({
      limit: "100kb",
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use(cookieParser());

  // Request-duration logging (see middleware/requestTiming.ts): makes real
  // warm-path latency visible in the Render logs and exposes cold starts.
  app.use(requestTiming);

  const api = express.Router();
  api.use(apiLimiter(60_000, 300)); // global baseline

  api.get("/health", (_req, res) =>
    res.json({
      data: {
        status: "ok",
        email: { sendingConfigured: emailStatus().sendingConfigured },
        otp: { enabled: otpEnabled(), configured: otpReady() },
        storage: { configured: imageStorageConfigured(), provider: "r2" },
      },
    }),
  );

  // Public + customer
  api.use("/auth", authRouter);
  api.use("/connect", connectRouter);
  api.use("/account", accountRouter);
  api.use("/cart", cartRouter);
  api.use(catalogRouter); // /products, /categories, /collections, /search
  api.use(reviewsRouter); // /products/:productId/reviews
  api.use("/orders", orderRouter);
  api.use("/shipping", shippingRouter);
  api.use("/returns", returnsRouter);
  api.use("/newsletter", newsletterRouter);
  api.use("/contact", contactRouter);
  api.use("/coupons", couponRouter); // public coupons + validation

  // Payments (webhook mounts under /payments too)
  api.use("/payments", paymentWebhookRouter);

  // Public carrier tracking webhook (authenticated with Shiprocket x-api-key).
  // Keep the callback path free of provider-name keywords per Shiprocket docs.
  api.use("/webhooks/carrier-updates", shiprocketWebhookRouter);

  // Resend inbound email webhook (public: verified via Svix signature)
  api.use("/webhooks/resend", resendInboundRouter);

  // Admin - all routes below require ADMIN role
  api.use(
    "/admin",
    adminRouter,
    adminImagesRouter,
    adminShippingRouter,
    adminReturnsRouter,
    adminReviewsRouter,
    adminNewsletterRouter,
    adminContactRouter,
    adminReportsRouter,
    adminInvoiceRouter,
    adminCatalogRouter,
  );
  // These routers declare their own sub-path routes ('/', '/:id', ...) and
  // apply requireAuth + requireRole('ADMIN') internally, so they mount at
  // their full admin sub-path.
  api.use("/admin/coupons", adminCouponRouter);
  api.use("/admin/settings", adminSettingsRouter);
  api.use("/cron", cronRouter);

  app.use(env.API_BASE_PATH, api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
};
