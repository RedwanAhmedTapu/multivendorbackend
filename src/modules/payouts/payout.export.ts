// src/modules/payouts/payout.export.ts
//
// XLSX exports: the bank sheet for an approved batch and the vendor statement.
// The workbook is built in memory and hashed; the hash is what the batch
// records (exportFileHash), so re-exporting different content is detectable.
// Full account numbers appear only when the caller holds payout:view-sensitive;
// otherwise the masked snapshot is written.

import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import type { VendorAccountRow } from "./payout.accounts.ts";
import { rawAccountNumber } from "./payout.accounts.ts";

export interface ExportItem {
  id: string;
  vendorId: string;
  amount: string;
  status: string;
  method?: string | null;
  reference?: string | null;
  paidAt?: Date | string | null;
  accountHolderNameSnapshot?: string | null;
  maskedNumberSnapshot?: string | null;
  paymentMethod?: string | null;
  paymentProviderName?: string | null;
  paymentAccountId?: string | null;
  vendor?: { storeName?: string | null } | null;
}

export interface ExportBatch {
  batchNumber: string;
  status: string;
  scheduledFor: Date | string;
  cycle?: string | null;
  periodKey?: string | null;
  approvedAt?: Date | string | null;
  approvedById?: string | null;
  totalAmount: string;
  items: ExportItem[];
}

const iso = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString().slice(0, 10) : "");
const header = (ws: ExcelJS.Worksheet) => {
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: ws.columnCount } };
};

function destination(item: ExportItem, accounts: Map<string, VendorAccountRow>, fullNumbers: boolean) {
  const acc = item.paymentAccountId ? accounts.get(item.paymentAccountId) : null;
  if (acc && fullNumbers) return rawAccountNumber(acc);
  return item.maskedNumberSnapshot ?? "";
}

export async function buildBatchWorkbook(batch: ExportBatch, accounts: Map<string, VendorAccountRow>, fullNumbers: boolean): Promise<{ buffer: Buffer; hash: string }> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "FinixMart";
  const ws = wb.addWorksheet("Payout batch");
  ws.columns = [
    { header: "Batch", key: "batch", width: 20 },
    { header: "Vendor", key: "vendor", width: 28 },
    { header: "Amount (BDT)", key: "amount", width: 14 },
    { header: "Method", key: "method", width: 16 },
    { header: "Payee", key: "payee", width: 26 },
    { header: "Destination", key: "destination", width: 24 },
    { header: "Status", key: "status", width: 14 },
    { header: "Reference", key: "reference", width: 24 },
    { header: "Paid on", key: "paidOn", width: 12 },
  ];
  for (const item of batch.items) {
    ws.addRow({
      batch: batch.batchNumber,
      vendor: item.vendor?.storeName ?? item.vendorId,
      amount: Number(item.amount),
      method: item.method ?? item.paymentMethod ?? "",
      payee: item.accountHolderNameSnapshot ?? "",
      destination: destination(item, accounts, fullNumbers),
      status: item.status,
      reference: item.reference ?? "",
      paidOn: iso(item.paidAt),
    });
  }
  header(ws);
  ws.getColumn("amount").numFmt = "#,##0.00";

  const meta = wb.addWorksheet("Batch");
  meta.columns = [
    { header: "Field", key: "field", width: 24 },
    { header: "Value", key: "value", width: 44 },
  ];
  meta.addRows([
    { field: "Batch", value: batch.batchNumber },
    { field: "Status", value: batch.status },
    { field: "Cycle", value: batch.cycle ?? "" },
    { field: "Period", value: batch.periodKey ?? "" },
    { field: "Scheduled for", value: iso(batch.scheduledFor) },
    { field: "Approved at", value: iso(batch.approvedAt) },
    { field: "Approved by", value: batch.approvedById ?? "" },
    { field: "Total (BDT)", value: Number(batch.totalAmount) },
    { field: "Account numbers", value: fullNumbers ? "Full (permission payout:view-sensitive)" : "Masked" },
  ]);
  header(meta);
  meta.getColumn("value").numFmt = "General";

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, hash: createHash("sha256").update(buffer).digest("hex") };
}

export interface StatementRow {
  date: string;
  batch: string;
  status: string;
  amount: number;
  method?: string | null;
  reference?: string | null;
  note?: string | null;
}

export async function buildStatementWorkbook(vendorId: string, rows: StatementRow[], range: { from?: string; to?: string }): Promise<{ buffer: Buffer; hash: string }> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "FinixMart";
  const ws = wb.addWorksheet("Statement");
  ws.columns = [
    { header: "Date", key: "date", width: 14 },
    { header: "Batch", key: "batch", width: 20 },
    { header: "Status", key: "status", width: 14 },
    { header: "Amount (BDT)", key: "amount", width: 14 },
    { header: "Method", key: "method", width: 16 },
    { header: "Reference", key: "reference", width: 24 },
    { header: "Note", key: "note", width: 32 },
  ];
  for (const r of rows) ws.addRow(r);
  header(ws);
  ws.getColumn("amount").numFmt = "#,##0.00";

  const meta = wb.addWorksheet("Vendor");
  meta.columns = [
    { header: "Field", key: "field", width: 20 },
    { header: "Value", key: "value", width: 44 },
  ];
  meta.addRows([
    { field: "Vendor", value: vendorId },
    { field: "From", value: range.from ?? "" },
    { field: "To", value: range.to ?? "" },
    { field: "Rows", value: rows.length },
  ]);
  header(meta);

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, hash: createHash("sha256").update(buffer).digest("hex") };
}
