import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { EFinancialsApiError } from "../api-error.js";
import type { EFinancialsClient } from "../client.js";
import { createSupplierTools } from "./suppliers.js";

const fixtures = JSON.parse(
  readFileSync(new URL("../__fixtures__/suppliers.json", import.meta.url), "utf8"),
);

function makeMockClient() {
  return {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    getAllPages: vi.fn(),
    request: vi.fn(),
  } as unknown as EFinancialsClient & {
    get: ReturnType<typeof vi.fn>;
    post: ReturnType<typeof vi.fn>;
    getAllPages: ReturnType<typeof vi.fn>;
  };
}

describe("createSupplierTools", () => {
  describe("resolve_supplier", () => {
    it("matches by reg_code, excludes own company, and stays read-only by default", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue(fixtures.clients_pool.items);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/vat_info") return fixtures.own_vat_info;
        if (path === "/v1/bank_accounts") return fixtures.own_bank_accounts;
        throw new Error(`Unexpected GET ${path}`);
      });

      const tools = createSupplierTools(client);
      const res = await tools.resolve_supplier.handler({
        reg_code: "90000001",
        vat_no: "EE900000002",
        name: "Lääne Logistika",
      });
      const data = JSON.parse(res.content[0].text);
      expect(data.status).toBe("matched");
      expect(data.method).toBe("reg_code");
      expect(data.confidence).toBe(1);
      expect(data.created).toBe(false);
      expect(data.match.id).toBe(201);
      expect(data.excluded_own_company_ids).toEqual([100]);
      expect(client.post).not.toHaveBeenCalled();
    });

    it("handles raw array bank_accounts and graceful fallback when own-company calls fail", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue(fixtures.clients_pool.items);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/vat_info") throw new Error("unavailable");
        if (path === "/v1/bank_accounts") return fixtures.own_bank_accounts.items;
        throw new Error(`Unexpected GET ${path}`);
      });

      const tools = createSupplierTools(client);
      const res = await tools.resolve_supplier.handler({ name: "Nordic SaaS" });
      const data = JSON.parse(res.content[0].text);
      expect(data.status).toBe("matched");
      expect(data.method).toBe("name");
      expect(data.match.id).toBe(203);
      expect(data.excluded_own_company_ids).toEqual([100]);
    });

    it("auto_create=true creates a supplier using create_client mapping when not found", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue(fixtures.clients_pool.items);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/vat_info") return fixtures.own_vat_info;
        if (path === "/v1/bank_accounts") return fixtures.own_bank_accounts;
        throw new Error(`Unexpected GET ${path}`);
      });
      client.post.mockResolvedValue({ id: 999, name: "New Vendor OÜ" });

      const tools = createSupplierTools(client);
      const res = await tools.resolve_supplier.handler({
        name: "New Vendor OÜ",
        reg_code: "90009999",
        vat_no: "EE900000099", // own VAT — must be stripped before creating
        iban: "EE005500005566778899",
        country_code: "EE",
        email: "ap@newvendor.example",
        payment_term_days: 14,
        auto_create: true,
      });
      const data = JSON.parse(res.content[0].text);
      expect(data.status).toBe("created");
      expect(data.method).toBe("auto_create");
      expect(data.created).toBe(true);
      expect(data.match.id).toBe(999);
      expect(client.post).toHaveBeenCalledWith(
        "/v1/clients",
        expect.objectContaining({
          name: "New Vendor OÜ",
          code: "90009999",
          invoice_vat_no: undefined,
          bank_account_no: "EE005500005566778899",
          cl_code_country: "EST",
          is_supplier: true,
          is_client: false,
          invoice_days: 14,
        }),
      );
    });

    it("throws when auto_create=true has no name, and rejects empty input", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue([]);
      client.get.mockResolvedValue({});

      const tools = createSupplierTools(client);
      await expect(
        tools.resolve_supplier.handler({ reg_code: "90008888", auto_create: true }),
      ).rejects.toThrow(/auto_create requires a non-empty name/);

      await expect(tools.resolve_supplier.handler({})).rejects.toThrow(
        /Provide at least one of reg_code, vat_no, iban, or name/,
      );

      await expect(
        tools.resolve_supplier.handler({ name: "X", name_threshold: 1.5 }),
      ).rejects.toThrow(/name_threshold/);
    });

    it("does not auto_create when match is ambiguous", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue([
        { id: 1, name: "Baltic Cloud East OÜ", is_supplier: true, is_active: true },
        { id: 2, name: "Baltic Cloud West OÜ", is_supplier: true, is_active: true },
      ]);
      client.get.mockResolvedValue({});

      const tools = createSupplierTools(client);
      const res = await tools.resolve_supplier.handler({
        name: "Baltic Cloud",
        auto_create: true,
      });
      const data = JSON.parse(res.content[0].text);
      expect(data.status).toBe("ambiguous");
      expect(data.created).toBe(false);
      expect(client.post).not.toHaveBeenCalled();
    });
  });

  describe("find_client_by_code", () => {
    it("uses server-side filter when API returns matching clients", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue([fixtures.clients_pool.items[1]]);

      const tools = createSupplierTools(client);
      const res = await tools.find_client_by_code.handler({
        code: "90000001",
        is_supplier: true,
      });
      const data = JSON.parse(res.content[0].text);
      expect(client.getAllPages).toHaveBeenCalledWith("/v1/clients", {
        is_supplier: true,
        code: "90000001",
      });
      expect(data.filter_mode).toBe("server");
      expect(data.count).toBe(1);
      expect(data.clients[0].id).toBe(201);
    });

    it("falls back to client-side filtering when server ignores code param", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue(fixtures.clients_pool.items);

      const tools = createSupplierTools(client);
      const res = await tools.find_client_by_code.handler({ code: "90000002", is_buyer: false });
      const data = JSON.parse(res.content[0].text);
      expect(data.filter_mode).toBe("client");
      expect(data.count).toBe(1);
      expect(data.clients[0].id).toBe(202);
    });

    it("falls back to client-side filtering on 400/422 API error and rethrows other errors", async () => {
      const client = makeMockClient();
      client.getAllPages
        .mockRejectedValueOnce(
          new EFinancialsApiError({
            kind: "http",
            message: "Unsupported param",
            httpStatus: 400,
            method: "GET",
            url: "https://rmp-api.rik.ee/v1/clients",
          }),
        )
        .mockResolvedValueOnce(fixtures.clients_pool.items);

      const tools = createSupplierTools(client);
      const res = await tools.find_client_by_code.handler({ code: "90000001" });
      const data = JSON.parse(res.content[0].text);
      expect(data.filter_mode).toBe("client");
      expect(data.count).toBe(1);
      expect(client.getAllPages).toHaveBeenCalledTimes(2);

      client.getAllPages.mockRejectedValueOnce(
        new EFinancialsApiError({
          kind: "http",
          message: "Server down",
          httpStatus: 500,
          method: "GET",
          url: "https://rmp-api.rik.ee/v1/clients",
        }),
      );
      await expect(tools.find_client_by_code.handler({ code: "90000001" })).rejects.toThrow(
        /Server down/,
      );
    });
  });

  describe("suggest_booking", () => {
    it("uses confirmed history only, matches description similarity, and reports source invoices", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue(fixtures.supplier_purchase_history.items);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/clients/201") return fixtures.clients_pool.items[1];
        if (path === "/v1/vat_info") return fixtures.own_vat_info;
        throw new Error(`Unexpected GET ${path}`);
      });

      const tools = createSupplierTools(client);
      const res = await tools.suggest_booking.handler({
        clients_id: 201,
        description: "Monthly cloud server hosting March",
      });
      const data = JSON.parse(res.content[0].text);
      expect(data.found).toBe(true);
      expect(data.selection_reason).toBe("description_similarity");
      expect(data.suggestion).toEqual({
        cl_purchase_articles_id: 44,
        purchase_accounts_id: 5210,
        purchase_accounts_dimensions_id: 10,
        vat_rate_dropdown: "24",
        vat_accounts_id: 1510,
        vat_accounts_dimensions_id: null,
        cl_vat_articles_id: 1,
        reversed_vat_id: null,
      });
      expect(data.source_invoices).toHaveLength(1);
      expect(data.source_invoices[0].id).toBe(501);
      expect(data.alternative_patterns).toHaveLength(1);
      expect(data.alternative_patterns[0].treatment.cl_purchase_articles_id).toBe(25);
      expect(data.reverse_charge.source).toBe("supplier_history");
    });

    it("hydrates line items when list response omits items and respects confirmed history over foreign default", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue([
        {
          id: 601,
          number: "DE-10",
          clients_id: 203,
          client_name: "Nordic SaaS GmbH",
          create_date: "2026-04-01",
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
        },
        {
          id: 602,
          number: "DE-11",
          clients_id: 203,
          client_name: "Nordic SaaS GmbH",
          create_date: "2026-03-01",
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
        },
      ]);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/clients/203") return fixtures.clients_pool.items[3];
        if (path === "/v1/vat_info") return fixtures.own_vat_info;
        if (path === "/v1/purchase_invoices/601") {
          return {
            id: 601,
            clients_id: 203,
            status: "CONFIRMED",
            items: [
              {
                custom_title: "SaaS license",
                cl_purchase_articles_id: 45,
                purchase_accounts_id: 5230,
                vat_rate_dropdown: "0",
                vat_accounts_id: 1510,
                cl_vat_articles_id: 1,
                reversed_vat_id: null,
              },
            ],
          };
        }
        if (path === "/v1/purchase_invoices/602") {
          throw new Error("transient 503");
        }
        throw new Error(`Unexpected GET ${path}`);
      });

      const tools = createSupplierTools(client);
      // Confirmed history with reversed_vat_id: null is preserved (not overridden by foreign default)
      const res = await tools.suggest_booking.handler({ clients_id: 203 });
      const data = JSON.parse(res.content[0].text);
      expect(data.found).toBe(true);
      expect(data.suggestion.reversed_vat_id).toBeNull();
      expect(data.reverse_charge.source).toBe("supplier_history");
      expect(client.get).toHaveBeenCalledWith("/v1/purchase_invoices/601");
      expect(client.get).toHaveBeenCalledWith("/v1/purchase_invoices/602");

      // Explicit reverse-charge phrase in the new invoice description still triggers reverse charge
      const resWithPhrase = await tools.suggest_booking.handler({
        clients_id: 203,
        description: "SaaS license — VAT reverse charge",
      });
      const dataWithPhrase = JSON.parse(resWithPhrase.content[0].text);
      expect(dataWithPhrase.suggestion.reversed_vat_id).toBe(4);
      expect(dataWithPhrase.reverse_charge.source).toBe("explicit_phrase");
    });

    it("refuses auto_create when input name matches own company via /v1/invoice_info or excluded client", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue(fixtures.clients_pool.items);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/vat_info") return fixtures.own_vat_info;
        if (path === "/v1/bank_accounts") return fixtures.own_bank_accounts;
        if (path === "/v1/invoice_info") return { invoice_company_name: "My Own Company OÜ" };
        throw new Error(`Unexpected GET ${path}`);
      });

      const tools = createSupplierTools(client);
      const res = await tools.resolve_supplier.handler({
        name: "My Own Company OÜ",
        vat_no: "EE900000099",
        auto_create: true,
      });
      const data = JSON.parse(res.content[0].text);
      expect(data.status).toBe("not_found");
      expect(data.created).toBe(false);
      expect(data.warnings).toContain(
        "Skipped auto_create because input name matches your own company.",
      );
      expect(client.post).not.toHaveBeenCalled();

      // Also refuse when /v1/invoice_info fails but name matches an excluded own-company client
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/vat_info") return fixtures.own_vat_info;
        if (path === "/v1/bank_accounts") return fixtures.own_bank_accounts;
        throw new Error("invoice_info unavailable");
      });
      const resExcluded = await tools.resolve_supplier.handler({
        name: "My Own Company AS",
        auto_create: true,
      });
      const dataExcluded = JSON.parse(resExcluded.content[0].text);
      expect(dataExcluded.status).toBe("not_found");
      expect(dataExcluded.created).toBe(false);
      expect(client.post).not.toHaveBeenCalled();
    });

    it("handles no confirmed history and graceful supplier/vat_info fallback", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue([]);
      client.get.mockRejectedValue(new Error("not found"));

      const tools = createSupplierTools(client);
      const res = await tools.suggest_booking.handler({
        clients_id: 999,
        description: "VAT reverse charge service",
      });
      const data = JSON.parse(res.content[0].text);
      expect(data.found).toBe(false);
      expect(data.selection_reason).toBe("no_confirmed_history");
      expect(data.suggestion).toBeNull();
      expect(data.reverse_charge.source).toBe("explicit_phrase");
      expect(data.reverse_charge.reversed_vat_id).toBe(4);

      await expect(
        tools.suggest_booking.handler({ clients_id: 999, max_invoices: 50 }),
      ).rejects.toThrow(/max_invoices/);
    });

    it("handles rejected bank_accounts and strips own reg_code/iban on auto_create while keeping valid vat_no", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue([]);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/vat_info") return { vat_number: "EE900000099", reg_code: "90000099" };
        if (path === "/v1/bank_accounts") throw new Error("bank unavailable");
        throw new Error(`Unexpected GET ${path}`);
      });
      client.post.mockResolvedValue({ id: 1001, name: "Clean Vendor OÜ" });

      const tools = createSupplierTools(client);
      const res = await tools.resolve_supplier.handler({
        name: "Clean Vendor OÜ",
        reg_code: "90000099",
        vat_no: "EE900077777",
        auto_create: true,
      });
      const data = JSON.parse(res.content[0].text);
      expect(data.status).toBe("created");
      expect(client.post).toHaveBeenCalledWith(
        "/v1/clients",
        expect.objectContaining({
          name: "Clean Vendor OÜ",
          invoice_vat_no: "EE900077777",
        }),
      );
      const postedBody = client.post.mock.calls[0][1] as Record<string, unknown>;
      expect(postedBody.code).toBeUndefined();
      expect(postedBody.bank_account_no).toBeUndefined();
    });

    it("strips own iban on auto_create when bank_accounts returns own iban", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue([]);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/vat_info") return fixtures.own_vat_info;
        if (path === "/v1/bank_accounts") return fixtures.own_bank_accounts;
        throw new Error(`Unexpected GET ${path}`);
      });
      client.post.mockResolvedValue({ id: 1002, name: "No Own Iban OÜ" });

      const tools = createSupplierTools(client);
      await tools.resolve_supplier.handler({
        name: "No Own Iban OÜ",
        iban: "EE009900009900009900",
        auto_create: true,
      });
      const postedBody = client.post.mock.calls[0][1] as Record<string, unknown>;
      expect(postedBody.bank_account_no).toBeUndefined();
    });
  });

  describe("suggest_booking hydration and tie-breaking", () => {
    it("sorts same-date confirmed invoices by id and preserves metadata when detail omits fields", async () => {
      const client = makeMockClient();
      client.getAllPages.mockResolvedValue([
        {
          id: 701,
          clients_id: 201,
          invoice_date: "2026-05-01",
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
        },
        {
          id: 702,
          clients_id: 201,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
        },
        {
          id: 703,
          clients_id: 201,
          invoice_date: "2026-05-01",
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
        },
      ]);
      client.get.mockImplementation(async (path: string) => {
        if (path === "/v1/clients/201") return fixtures.clients_pool.items[1];
        if (path === "/v1/vat_info") return fixtures.own_vat_info;
        if (path.startsWith("/v1/purchase_invoices/")) {
          return {
            items: [
              {
                custom_title: "Service",
                cl_purchase_articles_id: 44,
                purchase_accounts_id: 5210,
                vat_rate_dropdown: "24",
              },
            ],
          };
        }
        throw new Error(`Unexpected GET ${path}`);
      });

      const tools = createSupplierTools(client);
      const res = await tools.suggest_booking.handler({ clients_id: 201 });
      const data = JSON.parse(res.content[0].text);
      expect(data.found).toBe(true);
      expect(data.source_invoices.map((s: { id: number }) => s.id)).toEqual([703, 701, 702]);
    });
  });
});
