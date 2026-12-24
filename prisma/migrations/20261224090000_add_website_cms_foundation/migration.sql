-- KIEN Website CMS foundation.
-- This migration is additive: it does not alter existing commerce tables.

CREATE TYPE "WebsitePageStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'UNPUBLISHED');
CREATE TYPE "WebsiteSectionType" AS ENUM (
  'HERO_CAROUSEL',
  'SHOPPING_BENEFITS',
  'WORLD_COLLECTIONS',
  'PRODUCT_COLLECTION',
  'ATHLETE_MOMENTUM',
  'PRODUCT_FEATURES',
  'PROMOTIONAL_OFFERS',
  'BRAND_STORY'
);
CREATE TYPE "MediaAssetType" AS ENUM ('IMAGE', 'VIDEO');
CREATE TYPE "ScheduledPublicationStatus" AS ENUM ('PENDING', 'COMPLETED', 'CANCELLED', 'FAILED');

CREATE TABLE "WebsitePage" (
  "id" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "status" "WebsitePageStatus" NOT NULL DEFAULT 'DRAFT',
  "publishedSnapshot" JSONB,
  "publishedAt" TIMESTAMP(3),
  "seoTitle" TEXT,
  "seoDescription" TEXT,
  "seoImageUrl" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WebsitePage_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PageSection" (
  "id" TEXT NOT NULL,
  "pageId" TEXT NOT NULL,
  "type" "WebsiteSectionType" NOT NULL,
  "name" TEXT NOT NULL,
  "content" JSONB NOT NULL,
  "isEnabled" BOOLEAN NOT NULL DEFAULT true,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "PageSection_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MediaAsset" (
  "id" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "publicId" TEXT,
  "resourceType" TEXT,
  "mediaType" "MediaAssetType" NOT NULL,
  "format" TEXT,
  "fileName" TEXT NOT NULL,
  "altText" TEXT,
  "category" TEXT NOT NULL DEFAULT 'GENERAL',
  "width" INTEGER,
  "height" INTEGER,
  "bytes" INTEGER,
  "createdBy" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "MediaAsset_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ContentVersion" (
  "id" TEXT NOT NULL,
  "pageId" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "snapshot" JSONB NOT NULL,
  "publishedBy" TEXT,
  "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "changeNote" TEXT,
  CONSTRAINT "ContentVersion_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ScheduledPublication" (
  "id" TEXT NOT NULL,
  "pageId" TEXT NOT NULL,
  "publishAt" TIMESTAMP(3) NOT NULL,
  "status" "ScheduledPublicationStatus" NOT NULL DEFAULT 'PENDING',
  "createdBy" TEXT,
  "processedAt" TIMESTAMP(3),
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ScheduledPublication_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WebsitePage_slug_key" ON "WebsitePage"("slug");
CREATE INDEX "WebsitePage_status_updatedAt_idx" ON "WebsitePage"("status", "updatedAt");
CREATE INDEX "PageSection_pageId_sortOrder_idx" ON "PageSection"("pageId", "sortOrder");
CREATE INDEX "PageSection_pageId_isEnabled_idx" ON "PageSection"("pageId", "isEnabled");
CREATE INDEX "MediaAsset_category_createdAt_idx" ON "MediaAsset"("category", "createdAt");
CREATE INDEX "MediaAsset_mediaType_createdAt_idx" ON "MediaAsset"("mediaType", "createdAt");
CREATE INDEX "MediaAsset_publicId_idx" ON "MediaAsset"("publicId");
CREATE UNIQUE INDEX "ContentVersion_pageId_version_key" ON "ContentVersion"("pageId", "version");
CREATE INDEX "ContentVersion_pageId_publishedAt_idx" ON "ContentVersion"("pageId", "publishedAt");
CREATE INDEX "ScheduledPublication_status_publishAt_idx" ON "ScheduledPublication"("status", "publishAt");
CREATE INDEX "ScheduledPublication_pageId_status_idx" ON "ScheduledPublication"("pageId", "status");

ALTER TABLE "PageSection"
  ADD CONSTRAINT "PageSection_pageId_fkey"
  FOREIGN KEY ("pageId") REFERENCES "WebsitePage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ContentVersion"
  ADD CONSTRAINT "ContentVersion_pageId_fkey"
  FOREIGN KEY ("pageId") REFERENCES "WebsitePage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ScheduledPublication"
  ADD CONSTRAINT "ScheduledPublication_pageId_fkey"
  FOREIGN KEY ("pageId") REFERENCES "WebsitePage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
