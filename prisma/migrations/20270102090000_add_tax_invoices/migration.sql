ALTER TABLE "Product" ADD COLUMN "hsnCode" TEXT, ADD COLUMN "gstRateBps" INTEGER;
ALTER TABLE "OrderItem" ADD COLUMN "hsnCode" TEXT, ADD COLUMN "gstRateBps" INTEGER;

CREATE TABLE "TaxInvoice" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "invoiceNumber" TEXT NOT NULL,
  "financialYear" TEXT NOT NULL,
  "sequence" INTEGER NOT NULL,
  "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "issuedBy" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  CONSTRAINT "TaxInvoice_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TaxInvoice_orderId_key" ON "TaxInvoice"("orderId");
CREATE UNIQUE INDEX "TaxInvoice_invoiceNumber_key" ON "TaxInvoice"("invoiceNumber");
CREATE UNIQUE INDEX "TaxInvoice_financialYear_sequence_key" ON "TaxInvoice"("financialYear","sequence");
ALTER TABLE "TaxInvoice" ADD CONSTRAINT "TaxInvoice_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
