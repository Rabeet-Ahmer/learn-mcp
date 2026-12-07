import { describe, expect, it } from "vitest";
import {
  chunkImportRows,
  IMPORT_BATCH_SIZE,
  MAX_CSV_BYTES,
  MAX_IMPORT_ROWS,
  parseImportCsv,
} from "../src/queues/imports.js";

describe("order import helpers", () => {
  it("parses a valid CSV and preserves stable row numbers", () => {
    const csv = [
      "customer_email,sku,quantity,order_date,status,order_ref",
      "alice@example.com,GRN-001,2,2026-12-01,pending,ORD-A1",
      "bob@example.com,BEV-002,1,2026-12-02,confirmed,",
    ].join("\n");

    const parsed = parseImportCsv(csv);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows).toHaveLength(2);
    expect(parsed.rows[0]).toMatchObject({
      rowNumber: 1,
      customerEmail: "alice@example.com",
      sku: "GRN-001",
      quantity: 2,
      orderDate: "2026-12-01",
      status: "pending",
      orderRef: "ORD-A1",
    });
    expect(parsed.rows[1].rowNumber).toBe(2);
    expect(parsed.rows[1].status).toBe("confirmed");
    expect(parsed.rows[1].orderRef).toBeUndefined();
  });

  it("rejects missing header columns", () => {
    const parsed = parseImportCsv("email,sku,qty\nalice@example.com,GRN-001,1");
    expect(parsed.rows).toEqual([]);
    expect(parsed.errors[0]).toContain("missing required column");
  });

  it("reports invalid data rows without dropping valid rows", () => {
    const csv = [
      "customer_email,sku,quantity,order_date,status,order_ref",
      "alice@example.com,GRN-001,2,2026-12-01,pending,ORD-A1",
      "bad-row,GRN-001,0,2026-99-99,shipped,bad ref",
    ].join("\n");
    const parsed = parseImportCsv(csv);
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.errors).toHaveLength(1);
    expect(parsed.errors[0]).toContain("Row 2");
    expect(parsed.errors[0]).toContain("quantity");
  });

  it("chunks rows into queue batches", () => {
    const rows = Array.from({ length: IMPORT_BATCH_SIZE + 2 }, (_, i) => ({
      rowNumber: i + 1,
      rawRow: "r",
      customerEmail: "a@example.com",
      sku: "GRN-001",
      quantity: 1,
      status: "pending" as const,
    }));
    const chunks = chunkImportRows(rows, IMPORT_BATCH_SIZE);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(IMPORT_BATCH_SIZE);
    expect(chunks[1]).toHaveLength(2);
  });

  it("exposes limits that keep imports small enough for tool calls", () => {
    expect(MAX_IMPORT_ROWS).toBeGreaterThan(0);
    expect(MAX_CSV_BYTES).toBeGreaterThan(1024);
  });
});
