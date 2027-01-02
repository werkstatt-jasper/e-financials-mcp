import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import fixture from "../__fixtures__/documents.json" with { type: "json" };
import {
  DOCUMENT_ENTITY_TYPES,
  type DocumentEntityType,
  documentUserPath,
} from "../documents/document-user.js";
import {
  evaluateDuplicateCandidate,
  normalizeInvoiceNumber,
} from "../documents/duplicate-purchase-invoice.js";
import { checkAttachmentFromRecord } from "../documents/missing-documents.js";
import type { PurchaseInvoice } from "../types/invoice.js";
import { createDocumentTools } from "./documents.js";
import { createMockClient, parseToolJson } from "./test-helpers.js";

const PDF_BYTES = Buffer.from("%PDF-1.4\n%fake\n");
const PDF_BASE64 = PDF_BYTES.toString("base64");

let tempDirs: string[] = [];

function makeTempPdf(filename = "receipt.pdf"): string {
  const dir = mkdtempSync(join(tmpdir(), "efin-doc-test-"));
  tempDirs.push(dir);
  const filePath = join(dir, filename);
  writeFileSync(filePath, PDF_BYTES);
  return filePath;
}

afterEach(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
  vi.restoreAllMocks();
});

describe("unified document tools: attach_document, get_document, delete_document", () => {
  const cases: Array<{ entity_type: DocumentEntityType; resource: string; label: string }> = [
    { entity_type: "purchase_invoice", resource: "purchase_invoices", label: "purchase invoice" },
    { entity_type: "sale_invoice", resource: "sale_invoices", label: "sales invoice" },
    { entity_type: "journal", resource: "journals", label: "journal" },
    { entity_type: "transaction", resource: "transactions", label: "transaction" },
  ];

  it("maps every supported entity type to its document_user path", () => {
    expect(DOCUMENT_ENTITY_TYPES).toEqual([
      "purchase_invoice",
      "sale_invoice",
      "journal",
      "transaction",
    ]);
    for (const c of cases) {
      expect(documentUserPath(c.entity_type, 42)).toBe(`/v1/${c.resource}/42/document_user`);
    }
  });

  for (const c of cases) {
    it(`attach_document uploads via local path for ${c.entity_type}`, async () => {
      const client = createMockClient();
      vi.mocked(client.put).mockResolvedValue(fixture.upload_put_ok as never);
      const tools = createDocumentTools(client);
      const filePath = makeTempPdf("demo-doc.pdf");

      const result = await tools.attach_document.handler({
        entity_type: c.entity_type,
        id: 123,
        file_path: filePath,
      });

      expect(client.put).toHaveBeenCalledWith(`/v1/${c.resource}/123/document_user`, {
        name: "demo-doc.pdf",
        contents: PDF_BASE64,
      });
      const data = parseToolJson(result) as Record<string, unknown>;
      expect(data.success).toBe(true);
      expect(data.entity_type).toBe(c.entity_type);
      expect(data.id).toBe(123);
      expect(data.filename).toBe("demo-doc.pdf");
      expect(data.message).toBe(`File "demo-doc.pdf" uploaded to ${c.label} 123`);
      expect(data.response).toEqual(fixture.upload_put_ok);
    });

    it(`attach_document uploads via base64 input with filename override for ${c.entity_type}`, async () => {
      const client = createMockClient();
      vi.mocked(client.put).mockResolvedValue(fixture.upload_put_ok as never);
      const tools = createDocumentTools(client);

      const result = await tools.attach_document.handler({
        entity_type: c.entity_type,
        id: 456,
        file_path: `base64:pdf:${PDF_BASE64}`,
        filename: "Custom-Name.pdf",
      });

      expect(client.put).toHaveBeenCalledWith(`/v1/${c.resource}/456/document_user`, {
        name: "Custom-Name.pdf",
        contents: PDF_BASE64,
      });
      const data = parseToolJson(result) as Record<string, unknown>;
      expect(data.filename).toBe("Custom-Name.pdf");
    });

    it(`get_document fetches ApiFile for ${c.entity_type}`, async () => {
      const client = createMockClient();
      vi.mocked(client.get).mockResolvedValue(fixture.api_file as never);
      const tools = createDocumentTools(client);

      const result = await tools.get_document.handler({
        entity_type: c.entity_type,
        id: 77,
      });

      expect(client.get).toHaveBeenCalledWith(`/v1/${c.resource}/77/document_user`);
      expect(parseToolJson(result)).toEqual(fixture.api_file);
    });

    it(`delete_document deletes document_user for ${c.entity_type}`, async () => {
      const client = createMockClient();
      vi.mocked(client.delete).mockResolvedValue(fixture.delete_ok as never);
      const tools = createDocumentTools(client);

      const result = await tools.delete_document.handler({
        entity_type: c.entity_type,
        id: 88,
      });

      expect(client.delete).toHaveBeenCalledWith(`/v1/${c.resource}/88/document_user`);
      expect(parseToolJson(result)).toEqual(fixture.delete_ok);
    });
  }

  it("rejects unsupported entity_type on attach, get, and delete", async () => {
    const client = createMockClient();
    const tools = createDocumentTools(client);

    await expect(
      tools.attach_document.handler({
        entity_type: "client",
        id: 1,
        file_path: `base64:pdf:${PDF_BASE64}`,
      }),
    ).rejects.toThrow(/entity_type/);

    await expect(tools.get_document.handler({ entity_type: "product", id: 1 })).rejects.toThrow(
      /entity_type/,
    );

    await expect(tools.delete_document.handler({ entity_type: "unknown", id: 1 })).rejects.toThrow(
      /entity_type/,
    );
  });

  it("rejects invalid id or empty file_path on attach_document", async () => {
    const client = createMockClient();
    const tools = createDocumentTools(client);

    await expect(
      tools.attach_document.handler({
        entity_type: "purchase_invoice",
        id: 0,
        file_path: `base64:pdf:${PDF_BASE64}`,
      }),
    ).rejects.toThrow(/id/);

    await expect(
      tools.attach_document.handler({
        entity_type: "purchase_invoice",
        id: 5,
        file_path: "",
      }),
    ).rejects.toThrow(/file_path/);
  });
});

describe("find_missing_documents", () => {
  it("scans all four entity types with mixed attached/unattached entries and respects date range", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockImplementation(async (path: string) => {
      if (path === "/v1/purchase_invoices") return fixture.audit_purchase_invoices as never;
      if (path === "/v1/sale_invoices") return fixture.audit_sale_invoices as never;
      if (path === "/v1/transactions") return fixture.audit_transactions as never;
      return [] as never;
    });
    vi.mocked(client.get).mockImplementation(async (path: string) => {
      if (path === "/v1/journals") {
        return {
          items: [
            ...fixture.audit_journals,
            // Auto-generated invoice journal must be skipped by default
            {
              id: 3099,
              effective_date: "2026-02-12",
              title: "Auto purchase journal",
              operation_type: "PURCHASE_INVOICE",
              registered: true,
              is_deleted: false,
              base_document_files_id: null,
            },
          ],
          current_page: 1,
          total_pages: 1,
        } as never;
      }
      return {} as never;
    });
    const tools = createDocumentTools(client);

    const result = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
    });

    expect(client.get).toHaveBeenCalledWith("/v1/journals", {
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      operation_type: "ENTRY",
      page: 1,
    });

    const data = parseToolJson(result) as {
      totals: { scanned: number; with_document: number; missing: number; unchecked: number };
      by_entity_type: Record<
        string,
        { scanned: number; with_document: number; missing: number; unchecked: number }
      >;
      detail_fetches: number;
      truncated: boolean;
      truncation_reasons: string[];
      missing: Array<{
        entity_type: string;
        id: number;
        amount: number;
        counterparty: string | null;
        number: string | null;
      }>;
    };

    // Purchase: 1001 attached, 1002 missing, 1003 PROJECT missing (1004 VOID skipped, 1005 out of range skipped)
    expect(data.by_entity_type.purchase_invoice).toEqual({
      scanned: 3,
      with_document: 1,
      missing: 2,
      unchecked: 0,
    });
    // Sale: 2001 attached via files_id, 2002 PROJECT missing
    expect(data.by_entity_type.sale_invoice).toEqual({
      scanned: 2,
      with_document: 1,
      missing: 1,
      unchecked: 0,
    });
    // Journal: 3001 attached, 3002 missing
    expect(data.by_entity_type.journal).toEqual({
      scanned: 2,
      with_document: 1,
      missing: 1,
      unchecked: 0,
    });
    // Transaction: 4001 attached, 4002 missing
    expect(data.by_entity_type.transaction).toEqual({
      scanned: 2,
      with_document: 1,
      missing: 1,
      unchecked: 0,
    });

    expect(data.totals).toEqual({
      scanned: 9,
      with_document: 4,
      missing: 5,
      unchecked: 0,
    });
    expect(data.detail_fetches).toBe(0);
    expect(data.truncated).toBe(false);
    expect(data.truncation_reasons).toEqual([]);
    expect(data.missing.map((m) => `${m.entity_type}:${m.id}`)).toEqual([
      "purchase_invoice:1002",
      "purchase_invoice:1003",
      "sale_invoice:2002",
      "journal:3002",
      "transaction:4002",
    ]);
    expect(data.missing.find((m) => m.id === 3002)).toMatchObject({
      number: "11",
      amount: 75.5,
      counterparty: "Manual adjustment",
    });
  });

  it("filters by entity_types and excludes drafts when include_drafts is false", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockImplementation(async (path: string) => {
      if (path === "/v1/purchase_invoices") return fixture.audit_purchase_invoices as never;
      if (path === "/v1/sale_invoices") return fixture.audit_sale_invoices as never;
      if (path === "/v1/transactions") {
        return [
          ...fixture.audit_transactions,
          {
            id: 4003,
            date: "2026-02-23",
            amount: 10,
            cl_currencies_id: "EUR",
            type: "D",
            status: "PROJECT",
            uploaded_files_id: null,
          },
          {
            id: 4004,
            date: "2026-02-23",
            amount: 10,
            cl_currencies_id: "EUR",
            type: "D",
            status: "VOID",
            uploaded_files_id: null,
          },
        ] as never;
      }
      return [] as never;
    });
    vi.mocked(client.get).mockImplementation(async (path: string) => {
      if (path === "/v1/journals") {
        return {
          items: [
            ...fixture.audit_journals,
            {
              id: 3003,
              effective_date: "2026-02-21",
              title: "Draft journal",
              registered: false,
              is_deleted: false,
              base_document_files_id: null,
            },
            {
              id: 3004,
              effective_date: "2026-02-21",
              title: "Deleted journal",
              registered: true,
              is_deleted: true,
              base_document_files_id: null,
            },
          ],
          current_page: 1,
          total_pages: 1,
        } as never;
      }
      return {} as never;
    });
    const tools = createDocumentTools(client);

    const result = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: [
        "purchase_invoice",
        "sale_invoice",
        "journal",
        "transaction",
        "purchase_invoice",
      ],
      include_drafts: false,
    });

    const data = parseToolJson(result) as {
      entity_types: string[];
      totals: { scanned: number; missing: number };
      missing: Array<{ id: number }>;
    };

    expect(data.entity_types).toEqual([
      "purchase_invoice",
      "sale_invoice",
      "journal",
      "transaction",
    ]);
    expect(data.missing.map((m) => m.id)).toEqual([1002, 3002, 4002]);
    expect(data.totals.missing).toBe(3);
  });

  it("falls back to bounded per-item detail GETs when list items omit file-ID fields and reports truncation", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockResolvedValue([
      {
        id: 1,
        invoice_no: "LEGACY-1",
        clients_id: 10,
        supplier_name: "Fallback Vendor OÜ",
        invoice_date: "2026-02-05",
        total_amount: 50,
        cl_currencies_id: "EUR",
        status: "CONFIRMED",
        payment_status: "NOT_PAID",
      },
      {
        id: 2,
        clients_id: 10,
        create_date: "2026-02-06",
        gross_price: 60,
        cl_currencies_id: "EUR",
        status: "CONFIRMED",
        payment_status: "NOT_PAID",
      },
      {
        id: 3,
        clients_id: 10,
        create_date: "2026-02-07",
        gross_price: 70,
        cl_currencies_id: "EUR",
        status: "CONFIRMED",
        payment_status: "NOT_PAID",
      },
    ] as never);
    vi.mocked(client.get)
      .mockResolvedValueOnce({ id: 1, base_document_files_id: 555 } as never)
      .mockResolvedValueOnce({ id: 2 } as never); // detail omits field -> treated as missing

    const tools = createDocumentTools(client);
    const result = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: ["purchase_invoice"],
      max_detail_fetches: 2,
    });

    const data = parseToolJson(result) as {
      totals: { scanned: number; with_document: number; missing: number; unchecked: number };
      detail_fetches: number;
      truncated: boolean;
      truncation_reasons: string[];
      missing: Array<{ id: number }>;
    };

    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.get).toHaveBeenNthCalledWith(1, "/v1/purchase_invoices/1");
    expect(client.get).toHaveBeenNthCalledWith(2, "/v1/purchase_invoices/2");
    expect(data.detail_fetches).toBe(2);
    expect(data.totals).toEqual({ scanned: 3, with_document: 1, missing: 1, unchecked: 1 });
    expect(data.truncated).toBe(true);
    expect(data.truncation_reasons).toEqual(["detail_fetch_limit"]);
    expect(data.missing.map((m) => m.id)).toEqual([2]);
  });

  it("caps missing[] at max_items and reports max_items_limit truncation while keeping accurate totals", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockResolvedValue([
      {
        id: 10,
        date: "2026-02-01",
        amount: 10,
        cl_currencies_id: "EUR",
        type: "D",
        status: "CONFIRMED",
        description: "Fee A",
        uploaded_files_id: null,
      },
      {
        id: 11,
        date: "2026-02-02",
        amount: 20,
        cl_currencies_id: "EUR",
        type: "D",
        status: "CONFIRMED",
        uploaded_files_id: null,
      },
      {
        id: 12,
        date: "2026-02-03",
        amount: 30,
        cl_currencies_id: "EUR",
        type: "D",
        status: "CONFIRMED",
        transactions_files_id: 99,
      },
    ] as never);
    const tools = createDocumentTools(client);

    const result = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: ["transaction"],
      max_items: 1,
    });

    const data = parseToolJson(result) as {
      totals: { scanned: number; with_document: number; missing: number };
      truncated: boolean;
      truncation_reasons: string[];
      missing: Array<{ id: number; counterparty: string | null }>;
    };

    expect(data.totals).toMatchObject({ scanned: 3, with_document: 1, missing: 2 });
    expect(data.truncated).toBe(true);
    expect(data.truncation_reasons).toEqual(["max_items_limit"]);
    expect(data.missing).toHaveLength(1);
    expect(data.missing[0]).toMatchObject({ id: 10, counterparty: "Fee A" });
  });

  it("handles edge cases on sale_invoices, journals, transactions (missing dates, legacy fields, empty items)", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockImplementation(async (path: string) => {
      if (path === "/v1/sale_invoices") {
        return [
          {
            id: 21,
            clients_id: 1,
            client_name: "Buyer",
            status: "VOID",
            payment_status: null,
            cl_currencies_id: "EUR",
          },
          {
            id: 22,
            clients_id: 1,
            client_name: "Buyer",
            status: "CONFIRMED",
            payment_status: "PAID",
            cl_currencies_id: "EUR",
            // no dates -> excluded by inDateRange
          },
          {
            id: 23,
            invoice_no: "S-23",
            invoice_date: "2026-02-10",
            total_amount: 100,
            clients_id: 1,
            client_name: "Buyer",
            status: "CONFIRMED",
            payment_status: "PAID",
            cl_currencies_id: "EUR",
            base_document_files_id: null,
          },
        ] as never;
      }
      if (path === "/v1/transactions") {
        return [
          {
            id: 41,
            date: "2026-03-10",
            amount: 5,
            cl_currencies_id: "EUR",
            type: "D",
            status: "CONFIRMED",
            uploaded_files_id: null,
          },
        ] as never;
      }
      return [] as never;
    });
    vi.mocked(client.get).mockImplementation(async (path: string) => {
      if (path === "/v1/journals") {
        return {
          items: [
            {
              id: 31,
              effective_date: "2026-02-10",
              registered: true,
              base_document_files_id: null,
            },
            {
              id: 32,
              effective_date: "2026-03-10",
              registered: true,
              base_document_files_id: null,
            },
          ],
          current_page: 1,
          total_pages: 1,
        } as never;
      }
      return {} as never;
    });

    const tools = createDocumentTools(client);
    const result = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: ["sale_invoice", "journal", "transaction"],
    });

    const data = parseToolJson(result) as {
      missing: Array<{ id: number; amount: number; number: string | null }>;
    };
    expect(data.missing).toEqual([
      expect.objectContaining({ id: 23, number: "S-23", amount: 100 }),
      expect.objectContaining({ id: 31, number: null, amount: 0 }),
    ]);
  });

  it("checkAttachmentFromRecord returns undefined when attachment fields are absent", () => {
    expect(checkAttachmentFromRecord("purchase_invoice", { id: 1 })).toBeUndefined();
    expect(checkAttachmentFromRecord("sale_invoice", { id: 1 })).toBeUndefined();
    expect(checkAttachmentFromRecord("journal", { id: 1 })).toBeUndefined();
    expect(checkAttachmentFromRecord("transaction", { id: 1 })).toBeUndefined();
    expect(checkAttachmentFromRecord("sale_invoice", { base_document_files_id: 5 })).toBe(true);
    expect(checkAttachmentFromRecord("transaction", { transactions_files_id: 5 })).toBe(true);
  });

  it("validates date order and bounds on find_missing_documents", async () => {
    const client = createMockClient();
    const tools = createDocumentTools(client);

    await expect(
      tools.find_missing_documents.handler({
        start_date: "2026-03-01",
        end_date: "2026-02-01",
      }),
    ).rejects.toThrow(/start_date must be on or before end_date/);

    await expect(
      tools.find_missing_documents.handler({
        start_date: "2026-02-01",
        end_date: "2026-02-28",
        entity_types: [],
      }),
    ).rejects.toThrow(/entity_types/);

    await expect(
      tools.find_missing_documents.handler({
        start_date: "2026-02-01",
        end_date: "2026-02-28",
        max_detail_fetches: 500,
      }),
    ).rejects.toThrow(/Must be at most 200/);

    await expect(
      tools.find_missing_documents.handler({
        start_date: "2026-02-01",
        end_date: "2026-02-28",
        max_items: 5000,
      }),
    ).rejects.toThrow(/Must be at most 1000/);
  });

  it("covers fallback fields on purchase/sale invoices with missing date, number, or amount", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockImplementation(async (path: string) => {
      if (path === "/v1/purchase_invoices") {
        return [
          {
            id: 901,
            clients_id: 1,
            cl_currencies_id: "EUR",
            status: "CONFIRMED",
            payment_status: "NOT_PAID",
            base_document_files_id: null,
          },
          {
            id: 902,
            clients_id: 1,
            create_date: "2026-02-10",
            cl_currencies_id: "EUR",
            status: "CONFIRMED",
            payment_status: "NOT_PAID",
            base_document_files_id: null,
          },
        ] as never;
      }
      if (path === "/v1/sale_invoices") {
        return [
          {
            id: 903,
            clients_id: 1,
            client_name: "Buyer",
            create_date: "2026-02-10",
            cl_currencies_id: "EUR",
            status: "CONFIRMED",
            payment_status: "NOT_PAID",
            base_document_files_id: null,
          },
        ] as never;
      }
      return [] as never;
    });

    const tools = createDocumentTools(client);
    const result = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: ["purchase_invoice", "sale_invoice"],
    });
    const data = parseToolJson(result) as {
      missing: Array<{ id: number; amount: number; number: string | null }>;
    };
    expect(data.missing).toEqual([
      expect.objectContaining({ id: 902, amount: 0, number: null }),
      expect.objectContaining({ id: 903, amount: 0, number: null }),
    ]);
  });

  it("supports include_system_journals, max_detail_fetches=0, detail errors, and journal pagination truncation", async () => {
    const client = createMockClient();
    vi.mocked(client.get).mockResolvedValueOnce({
      items: [
        {
          id: 3100,
          effective_date: "2026-02-15",
          operation_type: "PURCHASE_INVOICE",
          registered: true,
          base_document_files_id: null,
        },
      ],
      current_page: 1,
      total_pages: 1,
    } as never);
    const tools = createDocumentTools(client);

    const sysResult = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: ["journal"],
      include_system_journals: true,
    });
    expect(client.get).toHaveBeenCalledWith("/v1/journals", {
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      page: 1,
    });
    expect((parseToolJson(sysResult) as { missing: Array<{ id: number }> }).missing[0].id).toBe(
      3100,
    );

    // Journal page limit reports journal_page_limit truncation instead of throwing
    vi.mocked(client.get).mockResolvedValueOnce({
      items: [],
      current_page: 1,
      total_pages: 5000,
    } as never);
    const truncResult = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: ["journal"],
    });
    expect(parseToolJson(truncResult)).toMatchObject({
      truncated: true,
      truncation_reasons: ["journal_page_limit"],
    });

    // Non-truncation journal error is rethrown
    vi.mocked(client.get).mockRejectedValueOnce(new Error("API 500"));
    await expect(
      tools.find_missing_documents.handler({
        start_date: "2026-02-01",
        end_date: "2026-02-28",
        entity_types: ["journal"],
      }),
    ).rejects.toThrow(/API 500/);

    // Detail GET error counts as unchecked with detail_fetch_error, and max_detail_fetches=0 skips GETs
    vi.mocked(client.getAllPages).mockResolvedValue([
      {
        id: 701,
        clients_id: 1,
        create_date: "2026-02-10",
        gross_price: 20,
        cl_currencies_id: "EUR",
        status: "CONFIRMED",
        payment_status: "NOT_PAID",
      },
    ] as never);
    vi.mocked(client.get).mockRejectedValueOnce(new Error("transient detail failure"));
    const detailErrRes = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: ["purchase_invoice"],
    });
    expect(parseToolJson(detailErrRes)).toMatchObject({
      totals: { scanned: 1, with_document: 0, missing: 0, unchecked: 1 },
      truncated: true,
      truncation_reasons: ["detail_fetch_error"],
    });

    const zeroFetchRes = await tools.find_missing_documents.handler({
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      entity_types: ["purchase_invoice"],
      max_detail_fetches: 0,
    });
    expect(parseToolJson(zeroFetchRes)).toMatchObject({
      detail_fetches: 0,
      totals: { scanned: 1, unchecked: 1 },
      truncation_reasons: ["detail_fetch_limit"],
    });
  });
});

describe("detect_duplicate_purchase_invoice", () => {
  it("normalises invoice numbers by stripping case, whitespace, and separators", () => {
    expect(normalizeInvoiceNumber("  INV-2026/0042  ")).toBe("inv20260042");
    expect(normalizeInvoiceNumber("inv_2026.0042#")).toBe("inv20260042");
    expect(normalizeInvoiceNumber(null)).toBe("");
  });

  it("matrix: exact match, same-number outside narrow window caught as likely, different supplier and VOID excluded", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockResolvedValue(fixture.duplicate_purchase_invoices as never);
    const tools = createDocumentTools(client);

    const result = await tools.detect_duplicate_purchase_invoice.handler({
      clients_id: 501,
      invoice_number: "INV-2026/0042",
      gross_amount: 248.0,
      invoice_date: "2026-02-10",
    });

    expect(client.getAllPages).toHaveBeenCalledWith("/v1/purchase_invoices", {
      start_date: "2025-11-12",
      end_date: "2026-05-11",
      clients_id: 501,
    });

    const data = parseToolJson(result) as {
      has_duplicates: boolean;
      highest_level: string | null;
      candidate_count: number;
      candidates: Array<{
        id: number;
        level: string;
        reasons: string[];
        amount_diff: number;
        date_diff_days: number;
      }>;
    };

    expect(data.has_duplicates).toBe(true);
    expect(data.highest_level).toBe("exact");
    expect(data.candidate_count).toBe(2);
    expect(data.candidates[0]).toMatchObject({
      id: 7001,
      level: "exact",
      reasons: ["same_supplier", "exact_invoice_number", "exact_amount", "exact_date"],
      amount_diff: 0,
      date_diff_days: 0,
    });
    expect(data.candidates[1]).toMatchObject({
      id: 7003,
      level: "likely",
      reasons: ["same_supplier", "exact_invoice_number", "exact_amount", "outside_date_window"],
      amount_diff: 0,
      date_diff_days: 21,
    });
  });

  it("matrix: normalised invoice number matches as exact", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockResolvedValue([
      fixture.duplicate_purchase_invoices[0],
    ] as never);
    const tools = createDocumentTools(client);

    const result = await tools.detect_duplicate_purchase_invoice.handler({
      clients_id: 501,
      invoice_number: " inv 2026-0042 ",
      gross_amount: 248.0,
      invoice_date: "2026-02-10",
    });

    const data = parseToolJson(result) as {
      highest_level: string;
      candidates: Array<{ level: string; reasons: string[] }>;
    };
    expect(data.highest_level).toBe("exact");
    expect(data.candidates[0].reasons).toEqual([
      "same_supplier",
      "normalized_invoice_number",
      "exact_amount",
      "exact_date",
    ]);
  });

  it("matrix: near amount matches as likely", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockResolvedValue([
      fixture.duplicate_purchase_invoices[0],
    ] as never);
    const tools = createDocumentTools(client);

    const result = await tools.detect_duplicate_purchase_invoice.handler({
      clients_id: 501,
      invoice_number: "INV-2026/0042",
      gross_amount: 248.45,
      invoice_date: "2026-02-10",
      amount_tolerance: 1.0,
    });

    const data = parseToolJson(result) as {
      highest_level: string;
      candidates: Array<{ level: string; reasons: string[]; amount_diff: number }>;
    };
    expect(data.highest_level).toBe("likely");
    expect(data.candidates[0]).toMatchObject({
      level: "likely",
      reasons: ["same_supplier", "exact_invoice_number", "near_amount", "exact_date"],
      amount_diff: 0.45,
    });
  });

  it("matrix: different supplier returns no duplicates", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockResolvedValue([
      fixture.duplicate_purchase_invoices[1],
    ] as never);
    const tools = createDocumentTools(client);

    const result = await tools.detect_duplicate_purchase_invoice.handler({
      clients_id: 501,
      invoice_number: "INV-2026/0042",
      gross_amount: 248.0,
      invoice_date: "2026-02-10",
    });

    const data = parseToolJson(result) as {
      has_duplicates: boolean;
      highest_level: string | null;
      candidates: unknown[];
    };
    expect(data.has_duplicates).toBe(false);
    expect(data.highest_level).toBeNull();
    expect(data.candidates).toEqual([]);
  });

  it("matrix: different-number outside date window returns no duplicates; same-number outside window still matches", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockResolvedValue([
      {
        ...fixture.duplicate_purchase_invoices[2],
        number: "INV-2026/0001",
      },
    ] as never);
    const tools = createDocumentTools(client);

    const diffNum = await tools.detect_duplicate_purchase_invoice.handler({
      clients_id: 501,
      invoice_number: "INV-2026/0042",
      gross_amount: 248.0,
      invoice_date: "2026-02-10",
      date_window_days: 7,
    });

    const diffData = parseToolJson(diffNum) as { has_duplicates: boolean; candidates: unknown[] };
    expect(diffData.has_duplicates).toBe(false);
    expect(diffData.candidates).toEqual([]);

    // Same number outside date window with a very different amount -> possible
    vi.mocked(client.getAllPages).mockResolvedValue([
      {
        ...fixture.duplicate_purchase_invoices[2],
        gross_price: 999,
      },
    ] as never);
    const sameNumDiffAmt = await tools.detect_duplicate_purchase_invoice.handler({
      clients_id: 501,
      invoice_number: "INV-2026/0042",
      gross_amount: 248.0,
      invoice_date: "2026-02-10",
      date_window_days: 7,
    });
    expect(parseToolJson(sameNumDiffAmt)).toMatchObject({
      has_duplicates: true,
      highest_level: "possible",
      candidates: [
        expect.objectContaining({
          id: 7003,
          level: "possible",
          reasons: ["same_supplier", "exact_invoice_number", "outside_date_window"],
        }),
      ],
    });
  });

  it("handles unresolved supplier_reg_code early return, raw code field, and currency mismatch", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockImplementation(async (path: string) => {
      if (path === "/v1/clients") {
        return [
          { id: 509, name: "Raw Code OÜ", code: "1234-5678", is_physical_entity: false },
        ] as never;
      }
      return [
        {
          id: 9301,
          number: "INV-FX-1",
          clients_id: 509,
          client_name: "Raw Code OÜ",
          create_date: "2026-02-10",
          gross_price: 100,
          cl_currencies_id: "USD",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
        {
          id: 9302,
          number: "INV-FX-OTHER",
          clients_id: 509,
          client_name: "Raw Code OÜ",
          create_date: "2026-02-10",
          gross_price: 100,
          cl_currencies_id: "USD",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
      ] as never;
    });
    const tools = createDocumentTools(client);

    // Unresolved supplier_reg_code without supplier_name returns early without scanning purchase_invoices
    const missingReg = await tools.detect_duplicate_purchase_invoice.handler({
      supplier_reg_code: "99999999",
      invoice_number: "INV-FX-1",
      gross_amount: 100,
      invoice_date: "2026-02-10",
    });
    expect(parseToolJson(missingReg)).toMatchObject({
      has_duplicates: false,
      checked_count: 0,
      warnings: [expect.stringContaining("99999999")],
    });
    expect(client.getAllPages).toHaveBeenCalledTimes(1);

    // Unresolved supplier_reg_code WITH supplier_name warns and still scans by supplier_name
    const fallbackName = await tools.detect_duplicate_purchase_invoice.handler({
      supplier_reg_code: "99999999",
      supplier_name: "Raw Code OÜ",
      invoice_number: "INV-FX-1",
      gross_amount: 100,
      invoice_date: "2026-02-10",
      currency: "EUR",
    });
    const fbData = parseToolJson(fallbackName) as {
      warnings: string[];
      candidates: Array<{ id: number; level: string; reasons: string[] }>;
    };
    expect(fbData.warnings).toHaveLength(1);
    // 9302 (same amount, different number, different currency USD vs EUR) is excluded;
    // 9301 (same invoice number, different currency) stays as possible with different_currency reason.
    expect(fbData.candidates).toEqual([
      expect.objectContaining({
        id: 9301,
        level: "possible",
        reasons: ["same_supplier", "exact_invoice_number", "different_currency", "exact_date"],
      }),
    ]);

    // Hyphenated supplier_reg_code matches raw `code` field on client
    const rawCodeMatch = await tools.detect_duplicate_purchase_invoice.handler({
      supplier_reg_code: "1234 5678",
      invoice_number: "INV-FX-1",
      gross_amount: 100,
      invoice_date: "2026-02-10",
      currency: "USD",
    });
    expect(parseToolJson(rawCodeMatch)).toMatchObject({
      highest_level: "exact",
      candidates: [
        expect.objectContaining({ id: 9301, level: "exact" }),
        expect.objectContaining({ id: 9302, level: "likely" }),
      ],
    });
  });

  it("ranks exact > likely > possible and supports supplier_name and supplier_reg_code", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockImplementation(async (path: string) => {
      if (path === "/v1/clients") return fixture.duplicate_clients as never;
      return [
        // possible: different number, near amount, different date within window
        {
          id: 8003,
          number: "OTHER-3",
          clients_id: 501,
          client_name: "Demo Supplies OÜ",
          create_date: "2026-02-12",
          gross_price: 248.5,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
        // likely: different number, exact amount, exact date
        {
          id: 8002,
          number: "OTHER-2",
          clients_id: 501,
          client_name: "Demo Supplies OÜ",
          create_date: "2026-02-10",
          gross_price: 248.0,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
        // possible: same number, very different amount, within window
        {
          id: 8004,
          number: "INV-2026/0042",
          clients_id: 501,
          client_name: "Demo Supplies OÜ",
          create_date: "2026-02-11",
          gross_price: 999.0,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
        // exact
        fixture.duplicate_purchase_invoices[0],
        // non-matching: different number and different amount
        {
          id: 8005,
          number: "UNRELATED",
          clients_id: 501,
          client_name: "Demo Supplies OÜ",
          create_date: "2026-02-10",
          gross_price: 10.0,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
      ] as never;
    });
    const tools = createDocumentTools(client);

    // Resolve via supplier_reg_code
    const regResult = await tools.detect_duplicate_purchase_invoice.handler({
      supplier_reg_code: "12345678",
      invoice_number: "INV-2026/0042",
      gross_amount: 248.0,
      invoice_date: "2026-02-10",
    });

    const regData = parseToolJson(regResult) as {
      candidates: Array<{ id: number; level: string }>;
    };
    expect(regData.candidates.map((c) => `${c.id}:${c.level}`)).toEqual([
      "7001:exact",
      "8002:likely",
      "8004:possible",
      "8003:possible",
    ]);

    // Match via supplier_name (exact and substring)
    const nameResult = await tools.detect_duplicate_purchase_invoice.handler({
      supplier_name: "demo supplies",
      invoice_number: "INV-2026/0042",
      gross_amount: 248.0,
      invoice_date: "2026-02-10",
    });
    const nameData = parseToolJson(nameResult) as {
      highest_level: string;
      candidate_count: number;
    };
    expect(nameData.highest_level).toBe("exact");
    expect(nameData.candidate_count).toBe(4);
  });

  it("handles edge cases in evaluateDuplicateCandidate (missing date, empty supplier name, exact supplier name)", () => {
    const baseParams = {
      resolvedClientIds: new Set<number>(),
      normalizedSupplierName: "acme oü",
      rawInvoiceNumber: "100",
      normalizedInvoiceNumber: "100",
      grossAmount: 50,
      invoiceDate: "2026-02-10",
      amountTolerance: 1,
      dateWindowDays: 7,
    };
    // Missing date
    expect(
      evaluateDuplicateCandidate(
        {
          id: 1,
          clients_id: 1,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: null,
        } as PurchaseInvoice,
        baseParams,
      ),
    ).toBeNull();
    // Missing supplier name on invoice
    expect(
      evaluateDuplicateCandidate(
        {
          id: 2,
          clients_id: 1,
          create_date: "2026-02-10",
          gross_price: 50,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: null,
        } as PurchaseInvoice,
        baseParams,
      ),
    ).toBeNull();
    // Exact supplier name match via legacy supplier_name & invoice_no & total_amount
    const hit = evaluateDuplicateCandidate(
      {
        id: 3,
        clients_id: 1,
        supplier_name: "Acme OÜ",
        invoice_no: "100",
        invoice_date: "2026-02-10",
        total_amount: 50,
        cl_currencies_id: "EUR",
        status: "CONFIRMED",
        payment_status: null,
      } as PurchaseInvoice,
      baseParams,
    );
    expect(hit?.level).toBe("exact");
  });

  it("validates required supplier identifier and parameter bounds", async () => {
    const client = createMockClient();
    const tools = createDocumentTools(client);

    await expect(
      tools.detect_duplicate_purchase_invoice.handler({
        invoice_number: "INV-1",
        gross_amount: 100,
        invoice_date: "2026-02-10",
      }),
    ).rejects.toThrow(/Provide at least one of clients_id, supplier_name, or supplier_reg_code/);

    await expect(
      tools.detect_duplicate_purchase_invoice.handler({
        clients_id: 1,
        invoice_number: "INV-1",
        gross_amount: 100,
        invoice_date: "2026-02-10",
        amount_tolerance: -1,
      }),
    ).rejects.toThrow(/non-negative/);

    await expect(
      tools.detect_duplicate_purchase_invoice.handler({
        clients_id: 1,
        invoice_number: "INV-1",
        gross_amount: 100,
        invoice_date: "2026-02-10",
        date_window_days: 120,
      }),
    ).rejects.toThrow(/date_window_days/);
  });

  it("covers reverse substring supplier match, missing invoice fields, missing reg_code, and sort tiebreakers", async () => {
    const client = createMockClient();
    vi.mocked(client.getAllPages).mockImplementation(async (path: string) => {
      if (path === "/v1/clients") {
        return [
          { id: 500, name: "No Reg OÜ", is_physical_entity: false },
          { id: 501, name: "Demo", reg_code: "12345678", is_physical_entity: false },
        ] as never;
      }
      return [
        // Two possible matches on same date_diff_days=1 with different amount_diff, plus tie on amount_diff -> id
        {
          id: 9103,
          clients_id: 501,
          create_date: "2026-02-11",
          gross_price: 248.6,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
        {
          id: 9102,
          clients_id: 501,
          create_date: "2026-02-11",
          gross_price: 248.2,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
        {
          id: 9101,
          clients_id: 501,
          create_date: "2026-02-11",
          gross_price: 248.2,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
        // Missing amount and number -> amount=0, not a match
        {
          id: 9104,
          clients_id: 501,
          create_date: "2026-02-10",
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "NOT_PAID",
        },
      ] as never;
    });
    const tools = createDocumentTools(client);

    const res = await tools.detect_duplicate_purchase_invoice.handler({
      supplier_reg_code: "12345678",
      invoice_number: "INV-X",
      gross_amount: 248.0,
      invoice_date: "2026-02-10",
    });
    const data = parseToolJson(res) as {
      candidates: Array<{ id: number; supplier_name: string | null }>;
    };
    expect(data.candidates.map((c) => c.id)).toEqual([9101, 9102, 9103]);
    expect(data.candidates[0].supplier_name).toBeNull();

    // Reverse substring: query supplier_name is longer than invoice client_name
    const hit = evaluateDuplicateCandidate(
      {
        id: 9200,
        clients_id: 99,
        client_name: "Demo",
        number: "INV-X",
        create_date: "2026-02-10",
        gross_price: 248.0,
        cl_currencies_id: "EUR",
        status: "CONFIRMED",
        payment_status: "NOT_PAID",
      } as PurchaseInvoice,
      {
        resolvedClientIds: new Set<number>(),
        normalizedSupplierName: "demo supplies oü",
        rawInvoiceNumber: "INV-X",
        normalizedInvoiceNumber: "invx",
        grossAmount: 248.0,
        invoiceDate: "2026-02-10",
        amountTolerance: 1,
        dateWindowDays: 7,
      },
    );
    expect(hit?.level).toBe("exact");
  });
});
