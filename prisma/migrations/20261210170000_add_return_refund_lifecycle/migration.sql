-- Return quantities and auditable gateway/manual refund legs.
-- Existing return requests represented the complete order item, so backfill
-- their quantity from the immutable OrderItem snapshot before enabling partial returns.

ALTER TABLE "ReturnRequest"
  ADD COLUMN "quantity" INTEGER NOT NULL DEFAULT 1;

UPDATE "ReturnRequest" AS rr
SET "quantity" = oi."quantity"
FROM "OrderItem" AS oi
WHERE rr."orderItemId" = oi."id";

-- Link a return request to its originating order item. Keep the item protected
-- while a return/refund audit record references it.
CREATE INDEX "ReturnRequest_orderItemId_idx" ON "ReturnRequest"("orderItemId");
ALTER TABLE "ReturnRequest"
  ADD CONSTRAINT "ReturnRequest_orderItemId_fkey"
  FOREIGN KEY ("orderItemId") REFERENCES "OrderItem"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- A customer return can create at most one gateway refund leg. Existing
-- PaymentRefund rows (such as COD cancellation deposits) remain unlinked.
ALTER TABLE "PaymentRefund"
  ADD COLUMN "returnRequestId" TEXT;
CREATE UNIQUE INDEX "PaymentRefund_returnRequestId_key"
  ON "PaymentRefund"("returnRequestId");
ALTER TABLE "PaymentRefund"
  ADD CONSTRAINT "PaymentRefund_returnRequestId_fkey"
  FOREIGN KEY ("returnRequestId") REFERENCES "ReturnRequest"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Manual refund leg for the COD cash portion. This is separate from the
-- legacy Refund table, which remains in place for historical compatibility.
CREATE TABLE "ManualRefund" (
  "id" TEXT NOT NULL,
  "returnRequestId" TEXT NOT NULL,
  "amountPaise" INTEGER NOT NULL,
  "method" TEXT NOT NULL,
  "transactionReference" TEXT,
  "status" TEXT NOT NULL DEFAULT 'INITIATED',
  "processedAt" TIMESTAMP(3),
  "processedBy" TEXT,
  "idempotencyKey" TEXT NOT NULL,
  "failureReason" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ManualRefund_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ManualRefund_returnRequestId_key"
  ON "ManualRefund"("returnRequestId");
CREATE UNIQUE INDEX "ManualRefund_idempotencyKey_key"
  ON "ManualRefund"("idempotencyKey");
CREATE INDEX "ManualRefund_status_idx" ON "ManualRefund"("status");
ALTER TABLE "ManualRefund"
  ADD CONSTRAINT "ManualRefund_returnRequestId_fkey"
  FOREIGN KEY ("returnRequestId") REFERENCES "ReturnRequest"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;
