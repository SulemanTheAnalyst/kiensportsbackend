import { describe, expect, it, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";

const run = process.env.TEST_DATABASE_URL ? describe : describe.skip;

run("admin inline taxonomy creation (integration)", () => {
  const prisma = new PrismaClient();
  let app: import("express").Express;
  let adminToken = "";
  let customerToken = "";
  const stamp = randomUUID();
  const categorySlug = "test-category-" + stamp;
  const collectionSlug = "test-collection-" + stamp;
  const productSlug = "test-taxonomy-product-" + stamp;
  const categoryBody = { name: "New Training Bags", slug: categorySlug, world: "sport", description: "Training collection category" };
  const collectionBody = { name: "New Performance Series", slug: collectionSlug };
  const userIds: string[] = [];
  const categoryPath = "/api/v1/admin/catalog/categories";
  const collectionPath = "/api/v1/admin/catalog/collections";

  beforeAll(async () => {
    const { createApp } = await import("../../src/app");
    app = createApp();
    for (const role of ["ADMIN", "CUSTOMER"] as const) {
      const email = `ci-taxonomy-${role.toLowerCase()}-${stamp}@example.com`;
      const user = await prisma.user.create({
        data: {
          email,
          passwordHash: await bcrypt.hash("Password1234", 4),
          firstName: "CI",
          lastName: "Taxonomy",
          emailVerifiedAt: new Date(),
          roles: { create: { role: { connect: { name: role } } } },
        },
      });
      userIds.push(user.id);
      const login = await request(app).post("/api/v1/auth/login").send({ email, password: "Password1234" });
      expect(login.status).toBe(200);
      if (role === "ADMIN") adminToken = login.body.data.accessToken;
      else customerToken = login.body.data.accessToken;
    }
  });

  afterAll(async () => {
    try {
      await prisma.product.deleteMany({ where: { slug: productSlug } });
      await prisma.category.deleteMany({ where: { slug: categorySlug } });
      await prisma.collection.deleteMany({ where: { slug: collectionSlug } });
      await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it("requires an authenticated admin for both create endpoints", async () => {
    for (const [path, body] of [[categoryPath, categoryBody], [collectionPath, collectionBody]] as const) {
      expect((await request(app).post(path).send(body)).status).toBe(401);
      expect((await request(app).post(path).set("Authorization", "Bearer " + customerToken).send(body)).status).toBe(403);
    }
  });

  it("validates category world, names and URL-safe slugs", async () => {
    for (const [path, body] of [
      [categoryPath, { ...categoryBody, world: "outdoors" }],
      [categoryPath, { ...categoryBody, world: undefined }],
      [categoryPath, { ...categoryBody, slug: "Not a slug" }],
      [collectionPath, { ...collectionBody, name: " " }],
      [collectionPath, { ...collectionBody, slug: "bad/slug" }],
    ] as const) {
      expect((await request(app).post(path).set("Authorization", "Bearer " + adminToken).send(body)).status).toBe(400);
    }
  });

  it("creates active taxonomy, lists it publicly, prevents duplicate slugs, and assigns it to a new product", async () => {
    const category = await request(app).post(categoryPath).set("Authorization", "Bearer " + adminToken).send(categoryBody);
    expect(category.status).toBe(201);
    expect(category.body.data).toMatchObject({ ...categoryBody, hasProducts: false });
    const collection = await request(app).post(collectionPath).set("Authorization", "Bearer " + adminToken).send(collectionBody);
    expect(collection.status).toBe(201);
    expect(collection.body.data).toMatchObject({ ...collectionBody, description: "", productCount: 0 });

    const categories = await request(app).get("/api/v1/categories?world=sport");
    expect(categories.status).toBe(200);
    expect(categories.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ slug: categorySlug, hasProducts: false })]));
    const collections = await request(app).get("/api/v1/collections");
    expect(collections.status).toBe(200);
    expect(collections.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ slug: collectionSlug, productCount: 0 })]));

    expect((await request(app).post(categoryPath).set("Authorization", "Bearer " + adminToken).send(categoryBody)).status).toBe(409);
    expect((await request(app).post(collectionPath).set("Authorization", "Bearer " + adminToken).send(collectionBody)).status).toBe(409);

    const created = await request(app)
      .post("/api/v1/admin/products")
      .set("Authorization", "Bearer " + adminToken)
      .send({
        slug: productSlug,
        name: "Taxonomy test product",
        shortDescription: "Test product",
        description: "Test product assigned to new taxonomy.",
        categorySlug,
        collectionSlug,
        status: "DRAFT",
        price: 1299,
        variants: [{ sku: "TAX-" + stamp.toUpperCase(), colorName: "Black", colorHex: "#000000", inventoryQty: 1 }],
      });
    expect(created.status).toBe(201);
    const product = await request(app)
      .get("/api/v1/admin/catalog/products/" + created.body.data.id)
      .set("Authorization", "Bearer " + adminToken);
    expect(product.status).toBe(200);
    expect(product.body.data).toMatchObject({ categorySlug, collectionSlug });
    const logs = await prisma.auditLog.findMany({
      where: { actorId: userIds[0], action: { in: ["CATEGORY_CREATED", "COLLECTION_CREATED"] } },
    });
    expect(logs.map((log) => log.action)).toEqual(expect.arrayContaining(["CATEGORY_CREATED", "COLLECTION_CREATED"]));
  });
});
