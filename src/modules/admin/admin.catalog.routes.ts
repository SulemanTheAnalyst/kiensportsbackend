import { Router } from "express";
import { z } from "zod";
import {
  Prisma,
  ProductStatus,
  Product,
  Category,
  Collection,
  ProductImage,
  ProductFeature,
  ProductVariant,
  Inventory,
} from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { requireAuth, requireRole } from "../../middleware/auth";
import { paiseToRupees } from "../../lib/money";
import { conflict, notFound } from "../../lib/errors";
import { audit } from "../../lib/audit";
import { validate } from "../../middleware/validate";

type FullProduct = Product & {
  category: Category;
  collection: Collection | null;
  images: ProductImage[];
  features: ProductFeature[];
  variants: Array<ProductVariant & { inventory: Inventory | null }>;
};

const toAdminProduct = (p: FullProduct) => ({
  id: p.id,
  slug: p.slug,
  name: p.name,
  shortDescription: p.shortDescription,
  description: p.description,
  status: p.status,
  price: paiseToRupees(p.pricePaise),
  compareAtPrice: p.compareAtPaise ? paiseToRupees(p.compareAtPaise) : null,
  categorySlug: p.category.slug,
  categoryName: p.category.name,
  categoryWorld: p.category.world,
  collectionSlug: p.collection?.slug ?? null,
  collectionName: p.collection?.name ?? null,
  isFeatured: p.isFeatured,
  isNewArrival: p.isNewArrival,
  isBestSeller: p.isBestSeller,
  dimensions: p.dimensions,
  weightGrams: p.weightGrams,
  hsnCode: p.hsnCode,
  gstRateBps: p.gstRateBps,
  lengthCm: p.lengthCm?.toNumber() ?? null,
  widthCm: p.widthCm?.toNumber() ?? null,
  heightCm: p.heightCm?.toNumber() ?? null,
  capacity: p.capacity,
  materials: p.materials,
  tags: p.tags,
  seoTitle: p.seoTitle,
  seoDescription: p.seoDescription,
  images: p.images.map((i) => ({
    id: i.id,
    url: i.url,
    alt: i.alt,
    colorName: i.colorName,
    sortOrder: i.sortOrder,
    mediaType: i.mediaType,
    publicId: i.publicId,
    resourceType: i.resourceType,
    format: i.format,
  })),
  features: p.features.map((f) => ({
    id: f.id,
    title: f.title,
    description: f.description,
    icon: f.icon,
    sortOrder: f.sortOrder,
  })),
  variants: p.variants.map((v) => ({
    id: v.id,
    sku: v.sku,
    colorName: v.colorName,
    colorHex: v.colorHex,
    size: v.size,
    price: v.pricePaise ? paiseToRupees(v.pricePaise) : null,
    isActive: v.isActive,
    inventory: v.inventory
      ? {
          availableQty: v.inventory.availableQty,
          reservedQty: v.inventory.reservedQty,
          soldQty: v.inventory.soldQty,
          lowStockThreshold: v.inventory.lowStockThreshold,
          updatedAt: v.inventory.updatedAt,
        }
      : null,
  })),
  createdAt: p.createdAt,
  updatedAt: p.updatedAt,
});

const fullInclude = {
  category: true,
  collection: true,
  images: { orderBy: { sortOrder: "asc" as const } },
  features: { orderBy: { sortOrder: "asc" as const } },
  variants: { include: { inventory: true }, orderBy: { sku: "asc" as const } },
};

/**
 * Admin catalog listing with search/filter support.
 *
 * The original GET /admin/products returns a compact summary without search.
 * This endpoint returns the full product record (images, features, variants
 * with inventory) so the admin edit forms work from real data. Taxonomy
 * creation below is audited just like product writes in admin.routes.ts.
 * ADMIN role enforced server-side below.
 */
export const adminCatalogRouter = Router();
adminCatalogRouter.use(requireAuth, requireRole("ADMIN"));

adminCatalogRouter.get("/catalog/products", async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(60, Math.max(1, Number(req.query.limit) || 25));
  const search =
    typeof req.query.search === "string" ? req.query.search.trim() : undefined;
  const status =
    typeof req.query.status === "string"
      ? (req.query.status as ProductStatus)
      : undefined;
  const category =
    typeof req.query.category === "string" ? req.query.category : undefined;
  const world =
    typeof req.query.world === "string" ? req.query.world : undefined;

  const where: Prisma.ProductWhereInput = {
    ...(status ? { status } : {}),
    ...(category ? { category: { slug: category } } : {}),
    ...(world ? { category: { world } } : {}),
    ...(search
      ? {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { slug: { contains: search, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const [items, total] = await Promise.all([
    prisma.product.findMany({
      where,
      include: fullInclude,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.product.count({ where }),
  ]);

  res.json({
    data: items.map(toAdminProduct),
    page,
    limit,
    total,
  });
});

// Full record of a single product for the admin edit form. Accepts either the
// product id or its slug (the existing admin product list links by slug).
adminCatalogRouter.get("/catalog/products/:productId", async (req, res) => {
  const key = String(req.params.productId);
  const product = await prisma.product.findFirst({
    where: { OR: [{ id: key }, { slug: key }] },
    include: fullInclude,
  });
  if (!product) throw notFound("Product not found");
  res.json({ data: toAdminProduct(product) });
});

const taxonomySchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: z.string().trim().min(2).max(60).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  description: z.string().trim().max(1000).default(""),
}).strict();

const categorySchema = taxonomySchema.extend({
  world: z.enum(["sport", "lifestyle"]),
});

adminCatalogRouter.post(
  "/catalog/categories",
  validate({ body: categorySchema }),
  async (req, res) => {
    const body = req.body as z.infer<typeof categorySchema>;
    let category: Category;
    try {
      category = await prisma.category.create({ data: body });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw conflict("CATEGORY_SLUG_EXISTS", "A category with this slug already exists.");
      }
      throw err;
    }
    await audit(req.user!.sub, "CATEGORY_CREATED", "Category", category.id, body, req.ip);
    res.status(201).json({
      data: {
        name: category.name,
        slug: category.slug,
        world: category.world,
        description: category.description,
        hasProducts: false,
      },
    });
  },
);

adminCatalogRouter.post(
  "/catalog/collections",
  validate({ body: taxonomySchema }),
  async (req, res) => {
    const body = req.body as z.infer<typeof taxonomySchema>;
    let collection: Collection;
    try {
      collection = await prisma.collection.create({ data: body });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw conflict("COLLECTION_SLUG_EXISTS", "A collection with this slug already exists.");
      }
      throw err;
    }
    await audit(req.user!.sub, "COLLECTION_CREATED", "Collection", collection.id, body, req.ip);
    res.status(201).json({ data: { ...collection, productCount: 0 } });
  },
);
