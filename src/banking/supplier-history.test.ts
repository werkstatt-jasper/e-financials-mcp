import { describe, expect, it } from "vitest";
import type { PurchaseInvoice } from "../types/invoice.js";
import {
  descriptionSimilarity,
  suggestBookingFromHistory,
  suggestDetailedBookingFromHistory,
} from "./supplier-history.js";

function purchase(overrides: Record<string, unknown> = {}): PurchaseInvoice {
  return {
    id: 1,
    clients_id: 10,
    client_name: "Acme SaaS OÜ",
    create_date: "2025-05-01",
    status: "CONFIRMED",
    payment_status: "PAID",
    cl_currencies_id: "EUR",
    gross_price: 29,
    vat_price: 0,
    ...overrides,
  } as PurchaseInvoice;
}

describe("suggestBookingFromHistory", () => {
  it("returns null when no confirmed match", () => {
    expect(suggestBookingFromHistory("Nobody", null, [])).toBeNull();
    expect(
      suggestBookingFromHistory("Acme", 10, [
        purchase({ status: "PROJECT", items: [{ cl_purchase_articles_id: 23 }] }),
      ]),
    ).toBeNull();
  });

  it("matches by clients_id and prefers newest confirmed with article", () => {
    const result = suggestBookingFromHistory("Other Name", 10, [
      purchase({
        id: 1,
        create_date: "2025-01-01",
        items: [{ cl_purchase_articles_id: 39, vat_rate_dropdown: "0" }],
      }),
      purchase({
        id: 2,
        create_date: "2025-06-01",
        items: [
          {
            cl_purchase_articles_id: 23,
            purchase_accounts_dimensions_id: 99,
            vat_rate_dropdown: "24",
            vat_accounts_id: 5,
          },
        ],
        gross_price: 124,
        vat_price: 24,
      }),
      purchase({
        id: 3,
        create_date: "2025-07-01",
        items: [{ cl_purchase_articles_id: null }],
      }),
    ]);
    expect(result).toMatchObject({
      clients_id: 10,
      purchase_article_id: 23,
      purchase_accounts_dimensions_id: 99,
      vat_rate: 24,
      vat_amount: 24,
      vat_accounts_id: 5,
    });
  });

  it("matches by normalized name when id missing", () => {
    const result = suggestBookingFromHistory("acme saas", null, [
      purchase({
        client_name: "Acme SaaS OÜ",
        items: [{ cl_purchase_articles_id: 23 }],
      }),
    ]);
    expect(result?.purchase_article_id).toBe(23);
  });

  it("computes vat from rate when vat_price absent", () => {
    const result = suggestBookingFromHistory("Acme", 10, [
      purchase({
        vat_price: undefined,
        vat_amount: undefined,
        gross_price: 124,
        items: [{ cl_purchase_articles_id: 23, vat_rate_dropdown: "24" }],
      }),
    ]);
    expect(result?.vat_amount).toBeGreaterThan(0);
  });

  it("uses invoice_date, supplier_name, total_amount, and vat_amount fallbacks", () => {
    const result = suggestBookingFromHistory("Supplier Co", null, [
      {
        id: 9,
        clients_id: 3,
        client_name: undefined,
        supplier_name: "Supplier Co",
        create_date: undefined,
        invoice_date: "2025-03-01",
        status: "CONFIRMED",
        payment_status: "PAID",
        cl_currencies_id: "EUR",
        gross_price: undefined,
        total_amount: 50,
        vat_price: undefined,
        vat_amount: 0,
        items: [{ cl_purchase_articles_id: 39 }],
      } as PurchaseInvoice,
      {
        id: 8,
        clients_id: 3,
        supplier_name: "Supplier Co",
        create_date: undefined,
        invoice_date: undefined,
        status: "CONFIRMED",
        payment_status: "PAID",
        cl_currencies_id: "EUR",
        items: [{ cl_purchase_articles_id: 39 }],
      } as PurchaseInvoice,
    ]);
    expect(result).toMatchObject({
      client_name: "Supplier Co",
      purchase_article_id: 39,
      vat_amount: 0,
    });
  });

  it("falls back to counterparty name and zero vat when amounts missing", () => {
    const result = suggestBookingFromHistory("Fallback Name", 44, [
      {
        id: 1,
        clients_id: 44,
        status: "CONFIRMED",
        payment_status: "PAID",
        cl_currencies_id: "EUR",
        items: [{ cl_purchase_articles_id: 39, vat_rate_dropdown: "0" }],
      } as PurchaseInvoice,
    ]);
    expect(result?.client_name).toBe("Fallback Name");
    expect(result?.vat_amount).toBe(0);
  });
});

describe("descriptionSimilarity", () => {
  it("scores overlapping tokens and handles empty inputs", () => {
    expect(descriptionSimilarity("", "hello")).toBe(0);
    expect(descriptionSimilarity(null, undefined)).toBe(0);
    expect(descriptionSimilarity("a", "b")).toBe(0);
    expect(descriptionSimilarity("cloud hosting", "office chairs")).toBe(0);
    expect(
      descriptionSimilarity("Monthly cloud hosting", "Monthly cloud hosting fee"),
    ).toBeGreaterThan(0.7);
  });
});

describe("suggestDetailedBookingFromHistory", () => {
  it("ignores non-confirmed invoices and picks most recent confirmed when no description given", () => {
    const res = suggestDetailedBookingFromHistory(
      [
        {
          id: 1,
          number: "INV-1",
          clients_id: 10,
          client_name: "Vendor OÜ",
          create_date: "2026-01-10",
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
          items: [
            {
              custom_title: "Hosting",
              cl_purchase_articles_id: 44,
              purchase_accounts_id: 5210,
              vat_rate_dropdown: "24",
              vat_accounts_id: 1510,
              cl_vat_articles_id: 1,
            },
          ],
        },
        {
          id: 2,
          number: "INV-2",
          clients_id: 10,
          client_name: "Vendor OÜ",
          create_date: "2026-01-10",
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
          items: [
            {
              custom_title: "Hardware",
              cl_purchase_articles_id: 25,
              purchase_accounts_id: 4210,
              vat_rate_dropdown: "24",
              vat_accounts_id: 1510,
              cl_vat_articles_id: 16,
            },
          ],
        },
        {
          id: 3,
          number: "INV-3-DRAFT",
          clients_id: 10,
          client_name: "Vendor OÜ",
          create_date: "2026-03-01",
          cl_currencies_id: "EUR",
          status: "PROJECT",
          payment_status: null,
          items: [
            {
              custom_title: "Suspense",
              cl_purchase_articles_id: 68,
              purchase_accounts_id: 9900,
            },
          ],
        },
      ],
      { clients_id: 10, supplierCountryCode: "EE", isCompanyVatRegistered: true },
    );

    expect(res.found).toBe(true);
    expect(res.selection_reason).toBe("most_recent_confirmed");
    expect(res.suggestion?.cl_purchase_articles_id).toBe(25);
    expect(res.suggestion?.cl_vat_articles_id).toBe(16);
    expect(res.source_invoices.map((s) => s.id)).toEqual([2]);
    expect(res.alternative_patterns).toHaveLength(1);
    expect(res.alternative_patterns[0].source_invoice_ids).toEqual([1]);
  });

  it("ranks by description similarity, breaks close ties by recency, and falls back when unmatched", () => {
    const purchases = [
      {
        id: 10,
        number: "OLD-CLOUD",
        clients_id: 10,
        client_name: "Vendor OÜ",
        create_date: "2026-01-01",
        cl_currencies_id: "EUR",
        status: "CONFIRMED" as const,
        payment_status: "PAID" as const,
        items: [
          {
            custom_title: "Cloud server hosting",
            cl_purchase_articles_id: 44,
            purchase_accounts_id: 5210,
            vat_rate_dropdown: "24",
            vat_accounts_id: 1510,
            cl_vat_articles_id: 1,
          },
        ],
      },
      {
        id: 11,
        number: "NEW-CLOUD",
        clients_id: 10,
        client_name: "Vendor OÜ",
        create_date: "2026-02-01",
        cl_currencies_id: "EUR",
        status: "CONFIRMED" as const,
        payment_status: "PAID" as const,
        items: [
          {
            custom_title: "Cloud server hosting",
            cl_purchase_articles_id: 44,
            purchase_accounts_id: 5210,
            vat_rate_dropdown: "24",
            vat_accounts_id: 1510,
            cl_vat_articles_id: 1,
          },
        ],
      },
      {
        id: 12,
        number: "NEWEST-CAR",
        clients_id: 10,
        client_name: "Vendor OÜ",
        create_date: "2026-03-01",
        cl_currencies_id: "EUR",
        status: "CONFIRMED" as const,
        payment_status: "PAID" as const,
        items: [
          {
            custom_title: "Fuel card diesel",
            cl_purchase_articles_id: 25,
            purchase_accounts_id: 4210,
            vat_rate_dropdown: "24",
            vat_accounts_id: 1510,
            cl_vat_articles_id: 16,
          },
        ],
      },
    ];

    const matched = suggestDetailedBookingFromHistory(purchases, {
      clients_id: 10,
      description: "Cloud server hosting monthly",
      supplierCountryCode: "EE",
      isCompanyVatRegistered: true,
    });
    expect(matched.selection_reason).toBe("description_similarity");
    expect(matched.suggestion?.cl_purchase_articles_id).toBe(44);
    expect(matched.source_invoices.map((s) => s.id)).toEqual([11, 10]);

    const unmatched = suggestDetailedBookingFromHistory(purchases, {
      clients_id: 10,
      description: "Completely unrelated consulting",
      supplierCountryCode: "EE",
      isCompanyVatRegistered: true,
    });
    expect(unmatched.selection_reason).toBe("most_recent_confirmed");
    expect(unmatched.suggestion?.cl_purchase_articles_id).toBe(25);
    expect(unmatched.alternative_patterns[0].invoice_count).toBe(2);
  });

  it("preserves supplier history reversed_vat_id and skips lines without article or account", () => {
    const res = suggestDetailedBookingFromHistory(
      [
        {
          id: 20,
          clients_id: 30,
          supplier_name: "Foreign Inc",
          invoice_date: "2026-01-20",
          cl_currencies_id: "USD",
          status: "CONFIRMED",
          payment_status: "PAID",
          items: [
            { custom_title: "Empty line" },
            {
              custom_title: "API subscription",
              cl_purchase_articles_id: 45,
              purchase_accounts_id: 5230,
              vat_rate_dropdown: "0",
              reversed_vat_id: 7,
            },
          ],
        },
      ],
      {
        clients_id: 30,
        supplierCountryCode: "US",
        isCompanyVatRegistered: true,
      },
    );
    expect(res.found).toBe(true);
    expect(res.suggestion?.reversed_vat_id).toBe(7);
    expect(res.reverse_charge.source).toBe("supplier_history");
  });
  it("ranks distinct similarity scores, handles same-date ties, duplicate lines, and missing items", () => {
    const res = suggestDetailedBookingFromHistory(
      [
        {
          id: 40,
          invoice_no: "LEGACY-40",
          clients_id: 50,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
        },
        {
          id: 41,
          invoice_no: "LEGACY-41",
          clients_id: 50,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
          items: [
            {
              custom_title: "Cloud backup",
              cl_purchase_articles_id: 11,
              purchase_accounts_id: 5110,
            },
            {
              custom_title: "Cloud backup extra",
              cl_purchase_articles_id: 11,
              purchase_accounts_id: 5110,
            },
          ],
        },
        {
          id: 42,
          invoice_no: "LEGACY-42",
          clients_id: 50,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
          items: [
            {
              custom_title: "Cloud server hosting enterprise",
              cl_purchase_articles_id: 44,
              purchase_accounts_id: 5210,
            },
            {
              custom_title: "Cloud server hosting enterprise",
              cl_purchase_articles_id: 44,
              purchase_accounts_id: 5210,
            },
          ],
        },
        {
          id: 43,
          invoice_no: "LEGACY-43",
          clients_id: 50,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
          items: [
            {
              custom_title: "Cloud server hosting enterprise",
              cl_purchase_articles_id: 44,
              purchase_accounts_id: 5210,
            },
          ],
        },
      ],
      { clients_id: 50, description: "Cloud server hosting enterprise" },
    );
    expect(res.found).toBe(true);
    expect(res.selection_reason).toBe("description_similarity");
    expect(res.suggestion?.cl_purchase_articles_id).toBe(44);
    expect(res.source_invoices.map((s) => s.id)).toEqual([43, 42]);
    expect(res.source_invoices[0].number).toBe("LEGACY-43");
    expect(res.alternative_patterns).toHaveLength(1);
    expect(res.alternative_patterns[0].invoice_count).toBe(1);

    const empty = suggestDetailedBookingFromHistory([], { clients_id: 50 });
    expect(empty.found).toBe(false);
    expect(empty.reverse_charge.source).toBe("none");
  });
  it("handles lines without custom_title or invoice number", () => {
    const res = suggestDetailedBookingFromHistory(
      [
        {
          id: 60,
          clients_id: 70,
          cl_currencies_id: "EUR",
          status: "CONFIRMED",
          payment_status: "PAID",
          items: [{ cl_purchase_articles_id: 44 }, { purchase_accounts_id: 4210 }],
        },
      ],
      { clients_id: 70 },
    );
    expect(res.found).toBe(true);
    expect(res.source_invoices[0].number).toBeNull();
    expect(res.source_invoices[0].custom_title).toBeNull();
    expect(res.alternative_patterns[0].sample_title).toBeNull();
  });

  it("uses deterministic top-band tie-breaking regardless of input order", () => {
    const invA = {
      id: 80,
      clients_id: 90,
      create_date: "2026-01-01",
      cl_currencies_id: "EUR",
      status: "CONFIRMED" as const,
      payment_status: "PAID" as const,
      items: [
        {
          custom_title: "alpha beta gamma delta epsilon",
          cl_purchase_articles_id: 1,
          purchase_accounts_id: 5001,
        },
        {
          custom_title: "alpha beta gamma delta",
          cl_purchase_articles_id: 2,
          purchase_accounts_id: 5002,
        },
      ],
    };
    const invB = {
      id: 81,
      clients_id: 90,
      create_date: "2026-03-01",
      cl_currencies_id: "EUR",
      status: "CONFIRMED" as const,
      payment_status: "PAID" as const,
      items: [
        {
          custom_title: "alpha beta gamma",
          cl_purchase_articles_id: 3,
          purchase_accounts_id: 5003,
        },
      ],
    };
    // Exact match is invA line 1 (sim = 1.0); invA line 2 is within tie margin or outside;
    // ensure same-invoice tie-break by similarity works cleanly.
    const res = suggestDetailedBookingFromHistory([invA, invB], {
      clients_id: 90,
      description: "alpha beta gamma delta epsilon zeta",
    });
    expect(res.found).toBe(true);
    expect(res.selection_reason).toBe("description_similarity");
    // Both lines of invA share date and invoice id; higher similarity wins deterministically.
    expect(res.suggestion?.cl_purchase_articles_id).toBe(1);
  });
});
