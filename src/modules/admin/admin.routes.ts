import { Router } from "express";
import { z } from "zod";
import { ProductStatus, Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { notFound, badRequest } from "../../lib/errors";
import { validate } from "../../middleware/validate";
import { requireAuth, requireRole } from "../../middleware/auth";
import { paiseToRupees, rupeesToPaise } from "../../lib/money";
import { audit } from "../../lib/audit";
import {
  notifyOrderCancelled,
  notifyOrderConfirmed,
  notifyOrderShipped,
} from "../email/order.emails";
import { destroyImage } from "./image.storage";
import { env } from "../../config/env";
import { expireStalePendingPayments } from "../order/order.service";
import {
  flushOutbox,
  recordBusinessEventInTx,
  orderNotificationPayload,
} from "../notifications/notifications";
import { releaseCouponRedemptionInTx } from "../coupon/coupon.service";
import { getSettings } from "../settings/settings.service";
import { sendEmailBackground } from "../email/email.service";
import { paymentService } from "../payment/payment.service";
import { logger } from "../../lib/logger";
import { canTransitionOrderStatus } from "../order/order.transitions";

// All admin routes require an authenticated user with the ADMIN role
// (enforced below with requireRole) and mutations are audit-logged.
export const adminRouter = Router();
adminRouter.use(requireAuth, requireRole("ADMIN"));

// ---------------- Products ----------------

const variantSchema = z.object({
  sku: z
    .string()
    .min(3)
    .max(60)
    .regex(/^[A-Z0-9-]+$/),
  colorName: z.string().min(1).max(60),
  colorHex: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  size: z.string().max(30).optional().nullable(),
  price: z.number().int().positive().optional(), // rupees override
  inventoryQty: z.number().int().min(0).default(0),
});

const imageEntrySchema = z.object({
  url: z.string().url().max(500),
  alt: z.string().max(200).optional(),
  colorName: z.string().max(60).optional(),
  mediaType: z.enum(["IMAGE", "VIDEO"]).optional(), // default IMAGE (legacy rows)
  publicId: z.string().max(300).optional(),
  resourceType: z.string().max(30).optional(),
  format: z.string().max(30).optional(),
});
const productBodySchema = z.object({
  slug: z
    .string()
    .min(2)
    .max(120)
    .regex(/^[a-z0-9-]+$/),
  name: z.string().min(2).max(200),
  shortDescription: z.string().max(500),
  description: z.string().min(10).max(10000),
  categorySlug: z.string().min(2).max(60),
  collectionSlug: z.string().max(60).optional().nullable(),
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).default("DRAFT"),
  price: z.number().int().positive(), // rupees
  compareAtPrice: z.number().int().positive().optional().nullable(),
  isFeatured: z.boolean().default(false),
  isNewArrival: z.boolean().default(false),
  isBestSeller: z.boolean().default(false),
  dimensions: z.string().max(120).optional().nullable(),
  weightGrams: z.number().int().positive().optional().nullable(),
  hsnCode: z.string().regex(/^(?:\d{4}|\d{6}|\d{8})$/).optional().nullable(),
  gstRateBps: z.number().int().min(1).max(10000).optional().nullable(),
  lengthCm: z.number().positive().max(1000).optional().nullable(),
  widthCm: z.number().positive().max(1000).optional().nullable(),
  heightCm: z.number().positive().max(1000).optional().nullable(),
  capacity: z.string().max(60).optional().nullable(),
  materials: z.array(z.string().max(120)).default([]),
  tags: z.array(z.string().max(40)).default([]),
  seoTitle: z.string().max(200).optional().nullable(),
  seoDescription: z.string().max(500).optional().nullable(),
  images: z.array(imageEntrySchema).default([]),
  features: z
    .array(
      z.object({
        title: z.string().max(120),
        description: z.string().max(1000),
        icon: z.string().max(60).optional(),
      }),
    )
    .default([]),
  variants: z.array(variantSchema).min(1),
});

// Update schemas: images/features entries may carry an existing `id`.
// Entries with an id are updated (and re-ordered by array position);
// entries without an id are created; existing rows whose ids are absent
// from the array are deleted. This keeps every PATCH atomic.
const imageUpdateSchema = imageEntrySchema.extend({
  alt: z.string().max(200).optional().nullable(),
  colorName: z.string().max(60).optional().nullable(),
  id: z.string().min(10).max(40).optional(),
});

const featureUpdateSchema = z.object({
  id: z.string().min(10).max(40).optional(),
  title: z.string().max(120),
  description: z.string().max(1000),
  icon: z.string().max(60).optional().nullable(),
});

const productUpdateSchema = productBodySchema.partial().extend({
  status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
  isFeatured: z.boolean().optional(),
  isNewArrival: z.boolean().optional(),
  isBestSeller: z.boolean().optional(),
  materials: z.array(z.string().max(120)).optional(),
  tags: z.array(z.string().max(40)).optional(),
  images: z.array(imageUpdateSchema).optional(),
  features: z.array(featureUpdateSchema).optional(),
});

adminRouter.get("/products", async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 25));
  const [items, total] = await Promise.all([
    prisma.product.findMany({
      include: {
        category: true,
        collection: true,
        variants: { include: { inventory: true } },
        _count: { select: { reviews: true } },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.product.count(),
  ]);
  res.json({
    data: items.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      status: p.status,
      category: p.category.slug,
      world: p.category.world,
      collection: p.collection?.slug ?? null,
      price: paiseToRupees(p.pricePaise),
      totalAvailable: p.variants.reduce(
        (a, v) => a + (v.inventory?.availableQty ?? 0),
        0,
      ),
      variantCount: p.variants.length,
    })),
    page,
    limit,
    total,
  });
});

adminRouter.post(
  "/products",
  validate({ body: productBodySchema }),
  async (req, res) => {
    const body = req.body as z.infer<typeof productBodySchema>;
    const category = await prisma.category.findUnique({
      where: { slug: body.categorySlug },
    });
    if (!category) throw badRequest("Unknown categorySlug");
    const dup = await prisma.product.findUnique({ where: { slug: body.slug } });
    if (dup) throw badRequest("A product with this slug already exists");
    const skus = body.variants.map((v) => v.sku);
    if (new Set(skus).size !== skus.length)
      throw badRequest("Duplicate SKUs in request");
    const lowStockDefault = (await getSettings()).inventory
      .lowStockThresholdDefault;

    const product = await prisma.$transaction(async (tx) => {
      const created = await tx.product.create({
        data: {
          slug: body.slug,
          name: body.name,
          shortDescription: body.shortDescription,
          description: body.description,
          status: body.status as ProductStatus,
          pricePaise: rupeesToPaise(body.price),
          compareAtPaise: body.compareAtPrice
            ? rupeesToPaise(body.compareAtPrice)
            : null,
          isFeatured: body.isFeatured,
          isNewArrival: body.isNewArrival,
          isBestSeller: body.isBestSeller,
          dimensions: body.dimensions ?? null,
          weightGrams: body.weightGrams ?? null,
          hsnCode: body.hsnCode ?? null,
          gstRateBps: body.gstRateBps ?? null,
          lengthCm: body.lengthCm ?? null,
          widthCm: body.widthCm ?? null,
          heightCm: body.heightCm ?? null,
          capacity: body.capacity ?? null,
          materials: body.materials,
          tags: body.tags.map((t) => t.toLowerCase()),
          seoTitle: body.seoTitle ?? null,
          seoDescription: body.seoDescription ?? null,
          category: { connect: { id: category.id } },
          collection: body.collectionSlug
            ? { connect: { slug: body.collectionSlug } }
            : undefined,
          images: {
            create: body.images.map((i, idx) => ({
              url: i.url,
              alt: i.alt,
              colorName: i.colorName,
              mediaType: i.mediaType ?? "IMAGE",
              publicId: i.publicId ?? null,
              resourceType: i.resourceType ?? null,
              format: i.format ?? null,
              sortOrder: idx,
            })),
          },
          features: {
            create: body.features.map((f, idx) => ({ ...f, sortOrder: idx })),
          },
          variants: {
            create: body.variants.map((v) => ({
              sku: v.sku,
              colorName: v.colorName,
              colorHex: v.colorHex,
              size: v.size ?? null,
              pricePaise: v.price ? rupeesToPaise(v.price) : null,
              inventory: {
                create: {
                  availableQty: v.inventoryQty,
                  lowStockThreshold: lowStockDefault,
                },
              },
            })),
          },
        },
      });
      for (const v of body.variants) {
        if (v.inventoryQty > 0) {
          await tx.inventoryMovement.create({
            data: {
              variantId: (
                await tx.productVariant.findUniqueOrThrow({
                  where: { sku: v.sku },
                })
              ).id,
              deltaQty: v.inventoryQty,
              type: "RESTOCK",
              reference: "initial:" + created.slug,
              actorId: req.user!.sub,
            },
          });
        }
      }
      return created;
    });
    await audit(
      req.user!.sub,
      "PRODUCT_CREATED",
      "Product",
      product.id,
      { slug: product.slug },
      req.ip,
    );
    res.status(201).json({ data: { id: product.id, slug: product.slug } });
  },
);

adminRouter.patch(
  "/products/:id",
  validate({
    params: z.object({ id: z.string().min(10).max(40) }),
    body: productUpdateSchema,
  }),
  async (req, res) => {
    const body = req.body as z.infer<typeof productUpdateSchema>;
    const productId = String(req.params.id);

    // Validate references BEFORE opening the transaction so bad requests
    // fail fast without any writes.
    if (body.categorySlug !== undefined) {
      const category = await prisma.category.findUnique({
        where: { slug: body.categorySlug },
      });
      if (!category) throw badRequest("Unknown categorySlug");
    }
    if (body.collectionSlug) {
      const collection = await prisma.collection.findUnique({
        where: { slug: body.collectionSlug },
      });
      if (!collection) throw badRequest("Unknown collectionSlug");
    }
    const existing = await prisma.product.findUnique({
      where: { id: productId },
      include: { images: true, features: true },
    });
    if (!existing) throw notFound("Product not found");
    if (body.slug !== undefined && body.slug !== existing.slug) {
      const dup = await prisma.product.findUnique({
        where: { slug: body.slug },
      });
      if (dup) throw badRequest("A product with this slug already exists");
    }
    if (body.images) {
      const ids = body.images.filter((i) => i.id).map((i) => i.id!);
      if (new Set(ids).size !== ids.length)
        throw badRequest("Duplicate image ids in request");
      const owned = new Set(existing.images.map((i) => i.id));
      for (const id of ids) {
        if (!owned.has(id))
          throw badRequest("Image id does not belong to this product");
      }
    }
    if (body.features) {
      const ids = body.features.filter((f) => f.id).map((f) => f.id!);
      if (new Set(ids).size !== ids.length)
        throw badRequest("Duplicate feature ids in request");
      const owned = new Set(existing.features.map((f) => f.id));
      for (const id of ids) {
        if (!owned.has(id))
          throw badRequest("Feature id does not belong to this product");
      }
    }

    const data: Prisma.ProductUpdateInput = {};
    if (body.slug !== undefined) data.slug = body.slug;
    if (body.name !== undefined) data.name = body.name;
    if (body.shortDescription !== undefined)
      data.shortDescription = body.shortDescription;
    if (body.description !== undefined) data.description = body.description;
    if (body.status !== undefined) data.status = body.status as ProductStatus;
    if (body.price !== undefined) data.pricePaise = rupeesToPaise(body.price);
    if (body.compareAtPrice !== undefined)
      data.compareAtPaise = body.compareAtPrice
        ? rupeesToPaise(body.compareAtPrice)
        : null;
    if (body.isFeatured !== undefined) data.isFeatured = body.isFeatured;
    if (body.isNewArrival !== undefined) data.isNewArrival = body.isNewArrival;
    if (body.isBestSeller !== undefined) data.isBestSeller = body.isBestSeller;
    if (body.dimensions !== undefined)
      data.dimensions = body.dimensions ?? null;
    if (body.weightGrams !== undefined)
      data.weightGrams = body.weightGrams ?? null;
    if (body.hsnCode !== undefined) data.hsnCode = body.hsnCode ?? null;
    if (body.gstRateBps !== undefined) data.gstRateBps = body.gstRateBps ?? null;
    if (body.lengthCm !== undefined) data.lengthCm = body.lengthCm ?? null;
    if (body.widthCm !== undefined) data.widthCm = body.widthCm ?? null;
    if (body.heightCm !== undefined) data.heightCm = body.heightCm ?? null;
    if (body.capacity !== undefined) data.capacity = body.capacity ?? null;
    if (body.materials !== undefined) data.materials = body.materials;
    if (body.tags !== undefined)
      data.tags = body.tags.map((t) => t.toLowerCase());
    if (body.seoTitle !== undefined) data.seoTitle = body.seoTitle ?? null;
    if (body.seoDescription !== undefined)
      data.seoDescription = body.seoDescription ?? null;
    if (body.categorySlug !== undefined)
      data.category = { connect: { slug: body.categorySlug } };
    if (body.collectionSlug !== undefined)
      data.collection = body.collectionSlug
        ? { connect: { slug: body.collectionSlug } }
        : { disconnect: true };

    const removedImageRefs: {
      url: string;
      publicId: string | null;
      resourceType: string | null;
    }[] = [];
    const updated = await prisma.$transaction(async (tx) => {
      if (body.images) {
        const keptIds = new Set(
          body.images.filter((i) => i.id).map((i) => i.id!),
        );
        for (const img of existing.images) {
          if (!keptIds.has(img.id)) {
            removedImageRefs.push({
              url: img.url,
              publicId: img.publicId,
              resourceType: img.resourceType,
            });
            await tx.productImage.delete({ where: { id: img.id } });
          }
        }
        let sortOrder = 0;
        for (const img of body.images) {
          const fields = {
            url: img.url,
            alt: img.alt ?? null,
            colorName: img.colorName ?? null,
            mediaType: img.mediaType ?? "IMAGE",
            publicId: img.publicId ?? null,
            resourceType: img.resourceType ?? null,
            format: img.format ?? null,
            sortOrder,
          };
          if (img.id) {
            await tx.productImage.update({
              where: { id: img.id },
              data: fields,
            });
          } else {
            await tx.productImage.create({
              data: { productId: existing.id, ...fields },
            });
          }
          sortOrder += 1;
        }
      }
      if (body.features) {
        const keptIds = new Set(
          body.features.filter((f) => f.id).map((f) => f.id!),
        );
        for (const feature of existing.features) {
          if (!keptIds.has(feature.id)) {
            await tx.productFeature.delete({ where: { id: feature.id } });
          }
        }
        let sortOrder = 0;
        for (const feature of body.features) {
          const fields = {
            title: feature.title,
            description: feature.description,
            icon: feature.icon ?? null,
            sortOrder,
          };
          if (feature.id) {
            await tx.productFeature.update({
              where: { id: feature.id },
              data: fields,
            });
          } else {
            await tx.productFeature.create({
              data: { productId: existing.id, ...fields },
            });
          }
          sortOrder += 1;
        }
      }
      return tx.product.update({ where: { id: existing.id }, data });
    });
    await audit(
      req.user!.sub,
      "PRODUCT_UPDATED",
      "Product",
      updated.id,
      body,
      req.ip,
    );

    // Best-effort cleanup AFTER the commit, and only for media that are no
    // longer referenced by any product (shared/seed URLs are never destroyed).
    for (const ref of removedImageRefs) {
      const stillUsed = await prisma.productImage.findFirst({
        where: { url: ref.url },
      });
      if (!stillUsed) await destroyImage(ref);
    }
    res.json({ data: { id: updated.id, slug: updated.slug } });
  },
);

// One-click archive: the safe alternative to deletion for products with order
// history. Idempotent. Keeps the product (and its order references) intact
// while removing it from the storefront (status ARCHIVED is not listed).
adminRouter.post(
  "/products/:id/archive",
  validate({ params: z.object({ id: z.string().min(10).max(40) }) }),
  async (req, res) => {
    const product = await prisma.product.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!product) throw notFound("Product not found");
    if (product.status === "ARCHIVED") {
      return res.json({
        data: { id: product.id, slug: product.slug, status: product.status },
      });
    }
    const updated = await prisma.product.update({
      where: { id: product.id },
      data: { status: "ARCHIVED" },
    });
    await audit(
      req.user!.sub,
      "PRODUCT_ARCHIVED",
      "Product",
      product.id,
      { slug: product.slug, from: product.status },
      req.ip,
    );
    res.json({
      data: { id: updated.id, slug: updated.slug, status: updated.status },
    });
  },
);

// Hard delete. Refused (409) when the product has ever appeared on an order -
// historical transaction data must never be destroyed. For products without
// order history the delete cascades to images/features/variants/inventory
// (all schema-level Cascade relations), is audit-logged, and removes only
// images hosted in our own storage.
adminRouter.delete(
  "/products/:id",
  validate({ params: z.object({ id: z.string().min(10).max(40) }) }),
  async (req, res) => {
    const product = await prisma.product.findUnique({
      where: { id: String(req.params.id) },
      include: { images: true },
    });
    if (!product) throw notFound("Product not found");

    const orderItemCount = await prisma.orderItem.count({
      where: { variant: { productId: product.id } },
    });
    if (orderItemCount > 0) {
      return res.status(409).json({
        error: {
          code: "PRODUCT_HAS_ORDERS",
          message:
            "This product has " +
            orderItemCount +
            " order item(s) and cannot be deleted without destroying order history. Archive it instead.",
          orderItemCount,
        },
      });
    }

    const imageRefs = product.images.map((i) => ({
      url: i.url,
      publicId: i.publicId,
      resourceType: i.resourceType,
    }));
    await prisma.$transaction(async (tx) => {
      await tx.product.delete({ where: { id: product.id } });
    });
    await audit(
      req.user!.sub,
      "PRODUCT_DELETED",
      "Product",
      product.id,
      { slug: product.slug, name: product.name },
      req.ip,
    );

    // Best-effort storage cleanup; only unreferenced hosted media.
    for (const ref of imageRefs) {
      const stillUsed = await prisma.productImage.findFirst({
        where: { url: ref.url },
      });
      if (!stillUsed) await destroyImage(ref);
    }
    res.json({ data: { id: product.id, deleted: true } });
  },
);

// ---------------- Inventory ----------------

adminRouter.post(
  "/inventory/adjust",
  validate({
    body: z.object({
      sku: z.string().min(3).max(60),
      deltaQty: z.number().int(),
      type: z.enum(["RESTOCK", "ADJUST"]).default("ADJUST"),
      reason: z.string().max(300).optional(),
    }),
  }),
  async (req, res) => {
    const variant = await prisma.productVariant.findUnique({
      where: { sku: req.body.sku },
      include: { inventory: true },
    });
    if (!variant) throw notFound("Variant not found for SKU " + req.body.sku);
    const settings = (await getSettings()).inventory;
    if (settings.adjustmentReasonRequired && !req.body.reason?.trim()) {
      throw badRequest("A reason is required for every stock adjustment");
    }
    const result = await prisma.$transaction(async (tx) => {
      // Lock the inventory row and read its latest committed quantity.
      const lockedInventory = await tx.$queryRaw<
        { availableQty: number; lowStockThreshold: number }[]
      >`
        SELECT "availableQty", "lowStockThreshold"
        FROM "Inventory"
        WHERE "variantId" = ${variant.id}
        FOR UPDATE
      `;

      const currentInventory = lockedInventory[0];

      if (!currentInventory) {
        throw notFound("Inventory record not found for SKU " + req.body.sku);
      }

      const newQty = currentInventory.availableQty + req.body.deltaQty;

      if (newQty < 0) {
        throw badRequest("Adjustment would make stock negative");
      }

      const inv = await tx.inventory.update({
        where: { variantId: variant.id },
        data: { availableQty: newQty },
      });

      await tx.inventoryMovement.create({
        data: {
          variantId: variant.id,
          deltaQty: req.body.deltaQty,
          type: req.body.type,
          reference: req.body.reason,
          actorId: req.user!.sub,
        },
      });

      return inv;
    });

    const newQty = result.availableQty;
    await audit(
      req.user!.sub,
      "INVENTORY_ADJUSTED",
      "Inventory",
      variant.id,
      req.body,
      req.ip,
    );
    // Post-commit, best-effort low-stock alert email (only when enabled and
    // the adjusted quantity is at or below the variant's threshold).
    if (
      settings.lowStockEmailAlerts &&
      result.lowStockThreshold !== null &&
      newQty <= result.lowStockThreshold
    ) {
      const notif = (await getSettings()).notifications;
      const productName =
        (
          await prisma.productVariant.findUnique({
            where: { id: variant.id },
            include: { product: { select: { name: true } } },
          })
        )?.product.name ?? "";
      sendEmailBackground({
        to: settings.alertRecipientsEmail || notif.businessNotificationEmail,
        subject: `[KIEN Sports] Low stock: ${variant.sku}`,
        html: `<p>Stock for <strong>${productName}</strong> (SKU ${variant.sku}) is now ${newQty} units, at or below its low-stock threshold (${result.lowStockThreshold}).</p>`,
        text: `Stock for ${productName} (SKU ${variant.sku}) is now ${newQty} units, at or below its low-stock threshold (${result.lowStockThreshold}).`,
      });
    }
    res.json({
      data: { sku: req.body.sku, availableQty: result.availableQty },
    });
  },
);

adminRouter.get("/inventory/low-stock", async (_req, res) => {
  const low = await prisma.inventory.findMany({
    where: { availableQty: { lte: prisma.inventory.fields.lowStockThreshold } },
    include: {
      variant: { include: { product: { select: { name: true, slug: true } } } },
    },
  });
  res.json({
    data: low.map((i) => ({
      sku: i.variant.sku,
      product: i.variant.product.name,
      availableQty: i.availableQty,
      reservedQty: i.reservedQty,
      threshold: i.lowStockThreshold,
    })),
  });
});

// ---------------- Orders ----------------

adminRouter.get("/orders", async (req, res) => {
  // Lazy sweep of stale prepaid attempts (releases inventory, cancels the
  // order, queues one expiration notification each). Fire-and-forget so the
  // listing never blocks on it.
  void expireStalePendingPayments().catch(() => undefined);
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 25));
  const status =
    typeof req.query.status === "string" ? req.query.status : undefined;
  const where = status ? { status: status as never } : {};
  const [items, total] = await Promise.all([
    prisma.order.findMany({
      where,
      include: { items: true, payments: true, shipments: true },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.order.count({ where }),
  ]);
  res.json({ data: items, page, limit, total });
});

adminRouter.post(
  "/orders/:orderNumber/transition",
  validate({
    params: z.object({ orderNumber: z.string().min(6).max(40) }),
    body: z.object({
      toStatus: z.enum([
        "CONFIRMED",
        "PROCESSING",
        "SHIPPED",
        "DELIVERED",
        "CANCELLED",
      ]),
      note: z.string().max(500).optional(),
    }),
  }),
  async (req, res) => {
    const order = await prisma.order.findUnique({
      where: { orderNumber: String(req.params.orderNumber) },
      include: { items: true, statusEvents: true, payments: true },
    });
    if (!order) throw notFound("Order not found");
    const to = req.body.toStatus;
    if (order.status === to) throw badRequest("Order already in status " + to);

    // Terminal states are never fulfilment-eligible again.
    if (["CANCELLED", "DELIVERED", "RETURNED"].includes(order.status)) {
      throw badRequest(
        "Order is " +
          order.status +
          " and can no longer be transitioned. Cancelled or completed orders are not eligible for fulfilment.",
      );
    }
    const isCod = order.paymentMode === "COD";
    // An unpaid prepaid attempt is not a business order yet: only CANCELLED is
    // available. Payment confirmation comes exclusively from the verified
    // provider webhook - never from the admin panel.
    if (order.status === "PENDING_PAYMENT" && to !== "CANCELLED") {
      throw badRequest(
        "This order is awaiting online payment verification. Only CANCELLED is allowed until the payment gateway verifies the payment.",
      );
    }
    // Fulfilment guard with distinct COD and prepaid policies:
    // - prepaid must be PAID (verified payment) before fulfilment;
    // - COD may proceed while COD_PENDING when the configured COD policy
    //   allows dispatch before collection (COD_ALLOW_DISPATCH_UNPAID=true).
    //   A COD order is never marked PAID before the cash is actually
    //   collected - that happens only via the collect-cod action.
    const codDispatchAllowed = env.COD_ALLOW_DISPATCH_UNPAID === "true";
    const fulfilmentAllowed =
      order.paymentStatus === "PAID" ||
      (isCod && order.paymentStatus === "COD_PENDING" && codDispatchAllowed);
    if (!fulfilmentAllowed && to !== "CANCELLED") {
      if (isCod && !codDispatchAllowed) {
        throw badRequest(
          "The configured COD policy requires cash collection before dispatch (COD_ALLOW_DISPATCH_UNPAID=false). Record the COD payment via the collect-payment action first.",
        );
      }
      throw badRequest(
        "A prepaid order cannot be fulfilled before its payment is verified. This order is " +
          order.paymentStatus +
          " (" +
          order.status +
          "); only CANCELLED is available right now.",
      );
    }

    let refundId: string | null = null;

    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "Order"
        WHERE id = ${order.id}
        FOR UPDATE
      `;

      const fresh = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: {
          items: true,
          payments: true,
          shipments: true,
        },
      });

      if (["CANCELLED", "DELIVERED", "RETURNED"].includes(fresh.status)) {
        throw badRequest("Order is already in a terminal state.");
      }

      if (fresh.status !== order.status) {
        throw badRequest("Order status changed. Refresh and try again.");
      }

      if (!canTransitionOrderStatus(fresh.status, to)) {
        throw badRequest(
          `Invalid order status transition: ${fresh.status} -> ${to}`,
        );
      }

      if (fresh.shipments.some(s => s.provider === "SHIPROCKET" && s.shiprocketCreateStatus !== "NOT_STARTED") && ["CANCELLED", "SHIPPED", "DELIVERED"].includes(to)) {
        throw badRequest("This order is managed by Shiprocket. Reconcile the provider shipment before cancellation, and use carrier tracking for dispatch/delivery.");
      }

      if (to === "CANCELLED" && fresh.paymentStatus === "PAID") {
        throw badRequest(
          "A paid order requires the appropriate refund process before cancellation.",
        );
      }

      const o = await tx.order.update({
        where: { id: fresh.id },
        data: { status: to },
      });
      await tx.orderStatusEvent.create({
        data: {
          orderId: order.id,
          fromStatus: order.status,
          toStatus: to,
          note: req.body.note,
          actorId: req.user!.sub,
        },
      });
      // Cancellation releases reserved/sold stock.
      if (to === "CANCELLED") {
        const paid = o.paymentStatus === "PAID";
        for (const item of fresh.items) {
          if (!item.variantId) continue;
          await tx.inventory.update({
            where: { variantId: item.variantId },
            data: paid
              ? {
                  soldQty: { decrement: item.quantity },
                  availableQty: { increment: item.quantity },
                }
              : {
                  reservedQty: { decrement: item.quantity },
                  availableQty: { increment: item.quantity },
                },
          });
          await tx.inventoryMovement.create({
            data: {
              variantId: item.variantId,
              deltaQty: item.quantity,
              type: "RELEASE",
              reference: o.orderNumber,
              actorId: req.user!.sub,
            },
          });
        }
        if (fresh.paymentMode === "COD") {
          const capturedDeposit = fresh.payments.find(
            (payment) =>
              payment.purpose === "COD_DEPOSIT" &&
              payment.status === "CAPTURED" &&
              payment.webhookVerifiedAt !== null,
          );

          if (capturedDeposit) {
            if (
              !capturedDeposit.providerPaymentId ||
              capturedDeposit.amountPaise !== fresh.codDepositPaise
            ) {
              throw badRequest(
                "Captured COD deposit is missing valid payment details. Cancellation cannot proceed.",
              );
            }

            const refund = await tx.paymentRefund.create({
              data: {
                paymentId: capturedDeposit.id,
                provider: capturedDeposit.provider,
                idempotencyKey: `cod-deposit-refund-${capturedDeposit.id}`,
                amountPaise: capturedDeposit.amountPaise,
                status: "INITIATED",
              },
            });

            refundId = refund.id;
          }
        }
        // Cancellation also releases any coupon redemption reserved by this
        // order so the coupon's usage count reflects reality.
        await releaseCouponRedemptionInTx(
          tx,
          order.id,
          "Order cancelled by admin",
        );
      }
      return o;
    });
    let refundResult: { status: string } | null = null;

    if (refundId) {
      try {
        refundResult =
          await paymentService.processCodCancellationRefund(refundId);
      } catch (error) {
        logger.error(
          {
            refundId,
            error: error instanceof Error ? error.message : "Unknown error",
          },
          "COD deposit refund processing failed after order cancellation",
        );

        refundResult = { status: "ERROR" };
      }
    }
    await audit(
      req.user!.sub,
      "ORDER_STATUS_CHANGED",
      "Order",
      order.id,
      { from: order.status, to },
      req.ip,
    );
    // Best-effort customer notifications AFTER the transaction committed.
    // No confirmation notification here. COD orders are confirmed only
    // after the refundable deposit is verified. Prepaid orders are confirmed
    // exclusively by the verified payment webhook.
    if (to === "SHIPPED") notifyOrderShipped(updated.orderNumber);
    if (to === "CANCELLED") notifyOrderCancelled(updated.orderNumber);
    res.json({
      data: {
        orderNumber: updated.orderNumber,
        status: updated.status,
        refundStatus: refundResult?.status ?? null,
      },
    });
  },
);

// No confirmation notification here. COD orders are confirmed only
// after the refundable deposit is verified. Prepaid orders are confirmed
// exclusively by the verified payment webhook.
adminRouter.post(
  "/orders/:orderNumber/collect-cod",
  validate({
    params: z.object({ orderNumber: z.string().min(6).max(40) }),
    body: z.object({ note: z.string().max(500).optional() }).optional(),
  }),
  async (req, res) => {
    const order = await prisma.order.findUnique({
      where: { orderNumber: String(req.params.orderNumber) },
      include: { items: true, payments: true },
    });

    if (!order) throw notFound("Order not found");

    if (order.paymentMode !== "COD") {
      throw badRequest("This is not a COD order.");
    }

    if (order.status === "CANCELLED") {
      throw badRequest("A cancelled order cannot record COD collection.");
    }

    if (order.paymentStatus === "PAID") {
      throw badRequest("COD payment has already been collected.");
    }

    if (order.paymentStatus !== "COD_PENDING") {
      throw badRequest("COD deposit has not been successfully verified.");
    }

    const depositCaptured = order.payments.some(
      (payment) =>
        payment.purpose === "COD_DEPOSIT" &&
        payment.status === "CAPTURED" &&
        payment.webhookVerifiedAt !== null,
    );

    if (!depositCaptured) {
      throw badRequest(
        "The refundable COD deposit must be captured before collection.",
      );
    }

    if (order.codBalancePaise <= 0) {
      throw badRequest("Invalid COD outstanding balance.");
    }

    const updated = await prisma.$transaction(async (tx) => {
      // Prevent concurrent collection or cancellation.
      await tx.$queryRaw`
        SELECT id FROM "Order"
        WHERE id = ${order.id}
        FOR UPDATE
      `;

      const fresh = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: {
          items: true,
          payments: true,
          codCollection: true,
        },
      });

      if (fresh.paymentMode !== "COD") {
        throw badRequest("This is not a COD order.");
      }

      if (fresh.paymentStatus !== "COD_PENDING") {
        throw badRequest(
          "COD payment has already been collected or is not eligible.",
        );
      }

      if (fresh.codCollection) {
        throw badRequest("A COD collection record already exists.");
      }

      const freshDepositCaptured = fresh.payments.some(
        (payment) =>
          payment.purpose === "COD_DEPOSIT" &&
          payment.status === "CAPTURED" &&
          payment.webhookVerifiedAt !== null,
      );

      if (!freshDepositCaptured) {
        throw badRequest("COD deposit verification is missing.");
      }

      const collectionAmountPaise = fresh.codBalancePaise;

      if (collectionAmountPaise <= 0) {
        throw badRequest("Invalid COD outstanding balance.");
      }

      // Record the actual outstanding cash collected.
      await tx.codCollection.create({
        data: {
          orderId: fresh.id,
          amountPaise: collectionAmountPaise,
          collectedBy: req.user!.sub,
          note: req.body?.note ?? null,
        },
      });

      const o = await tx.order.update({
        where: { id: fresh.id },
        data: { paymentStatus: "PAID" },
      });

      await tx.orderStatusEvent.create({
        data: {
          orderId: fresh.id,
          fromStatus: fresh.status,
          toStatus: fresh.status,
          note:
            `COD balance of ₹${paiseToRupees(collectionAmountPaise)} collected` +
            (req.body?.note ? ` - ${req.body.note}` : ""),
          actorId: req.user!.sub,
        },
      });

      // Convert reserved inventory into sold inventory exactly once.
      for (const item of fresh.items) {
        if (!item.variantId) continue;

        await tx.inventory.update({
          where: { variantId: item.variantId },
          data: {
            reservedQty: { decrement: item.quantity },
            soldQty: { increment: item.quantity },
          },
        });

        await tx.inventoryMovement.create({
          data: {
            variantId: item.variantId,
            deltaQty: item.quantity,
            type: "SALE",
            reference: o.orderNumber,
            actorId: req.user!.sub,
          },
        });
      }
      await recordBusinessEventInTx(
        tx,
        "COD_COLLECTED",
        "COD_COLLECTED:" + order.id,
        orderNotificationPayload(
          { ...fresh, paymentStatus: "PAID" },
          {
            reason: `COD balance of ₹${paiseToRupees(collectionAmountPaise)} collected and reconciled`,
          },
        ),
      );

      return {
        order: o,
        amountPaise: collectionAmountPaise,
      };
    });

    await audit(
      req.user!.sub,
      "COD_PAYMENT_COLLECTED",
      "Order",
      order.id,
      { amountPaise: updated.amountPaise, note: req.body?.note },
      req.ip,
    );

    void flushOutbox().catch(() => undefined);

    res.json({
      data: {
        orderNumber: updated.order.orderNumber,
        paymentStatus: "PAID",
        collectedAmount: paiseToRupees(updated.amountPaise),
      },
    });
  },
);

// ---------------- COD cancellation refund recovery ----------------

// List COD cancellation refunds for operational review.
adminRouter.get("/cod-cancellation-refunds", async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));

  const allowedStatuses = [
    "INITIATED",
    "PROCESSING",
    "UNKNOWN",
    "PENDING",
    "PROCESSED",
    "FAILED",
  ];

  const requestedStatus =
    typeof req.query.status === "string" ? req.query.status : undefined;

  if (requestedStatus && !allowedStatuses.includes(requestedStatus)) {
    throw badRequest("Invalid refund status filter");
  }

  const where: Prisma.PaymentRefundWhereInput = {
    returnRequestId: null,
    ...(requestedStatus ? { status: requestedStatus } : {}),
    payment: {
      purpose: "COD_DEPOSIT" as const,
      order: {
        paymentMode: "COD" as const,
        status: "CANCELLED",
      },
    },
  };

  const [items, total] = await Promise.all([
    prisma.paymentRefund.findMany({
      where,
      include: {
        payment: {
          select: {
            id: true,
            provider: true,
            providerPaymentId: true,
            amountPaise: true,
            status: true,
            order: {
              select: {
                id: true,
                orderNumber: true,
                status: true,
                paymentStatus: true,
                paymentMode: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.paymentRefund.count({ where }),
  ]);

  res.json({ data: items, page, limit, total });
});

// Process a COD cancellation refund that has not yet been submitted.
adminRouter.post(
  "/cod-cancellation-refunds/:refundId/process",
  validate({
    params: z.object({
      refundId: z.string().min(1).max(128),
    }),
  }),
  async (req, res) => {
    const refundId = String(req.params.refundId);

    const result = await paymentService.processCodCancellationRefund(refundId);

    await audit(
      req.user!.sub,
      "COD_CANCELLATION_REFUND_PROCESSED",
      "PaymentRefund",
      refundId,
      { status: result.status },
      req.ip,
    );

    res.json({ data: result });
  },
);

// Check the current provider status of an existing COD cancellation refund.
adminRouter.post(
  "/cod-cancellation-refunds/:refundId/reconcile",
  validate({
    params: z.object({
      refundId: z.string().min(1).max(128),
    }),
  }),
  async (req, res) => {
    const refundId = String(req.params.refundId);

    const result =
      await paymentService.reconcileCodCancellationRefund(refundId);

    await audit(
      req.user!.sub,
      "COD_CANCELLATION_REFUND_RECONCILED",
      "PaymentRefund",
      refundId,
      { status: result.status },
      req.ip,
    );

    res.json({ data: result });
  },
);

// Attach a provider refund ID found during manual provider-dashboard review.
adminRouter.post(
  "/cod-cancellation-refunds/:refundId/provider-refund-id",
  validate({
    params: z.object({
      refundId: z.string().min(1).max(128),
    }),
    body: z.object({
      providerRefundId: z.string().trim().min(6).max(128),
    }),
  }),
  async (req, res) => {
    const refundId = String(req.params.refundId);

    const result = await paymentService.attachCodCancellationRefundId(
      refundId,
      req.body.providerRefundId,
    );

    await audit(
      req.user!.sub,
      "COD_CANCELLATION_REFUND_ID_ATTACHED",
      "PaymentRefund",
      refundId,
      {
        providerRefundId: req.body.providerRefundId,
        status: result.status,
      },
      req.ip,
    );

    res.json({ data: result });
  },
);

// Ops endpoint: expire stale prepaid checkout attempts (TTL from
// PENDING_PAYMENT_TTL_MINUTES). Releases their inventory reservation and
// queues exactly one expiration notification per attempt. Also intended for
// a scheduled Render cron job.
adminRouter.post("/orders/expire-pending", async (_req, res) => {
  const expired = await expireStalePendingPayments();
  res.json({ data: { expired } });
});

// ---------------- Audit trail viewer ----------------

adminRouter.get("/audit-logs", async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const logs = await prisma.auditLog.findMany({
    orderBy: { createdAt: "desc" },
    skip: (page - 1) * 50,
    take: 50,
  });
  res.json({ data: logs, page });
});
