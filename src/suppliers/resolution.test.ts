import { describe, expect, it } from "vitest";
import {
  type ClientRecord,
  extractOwnCompanyIdentity,
  isOwnCompanyClient,
  levenshteinDistance,
  nameSimilarity,
  normalizeCode,
  normalizeIban,
  normalizeVatNo,
  readClientCountryCode,
  readClientIban,
  readClientRegCode,
  readClientVatNo,
  resolveSupplierMatch,
  stripLegalForms,
} from "./resolution.js";

function makeClient(overrides: Partial<ClientRecord> & { id: number; name: string }): ClientRecord {
  return {
    reg_code: null,
    vat_no: null,
    email: null,
    phone: null,
    address: null,
    city: null,
    postal_code: null,
    country_code: "EE",
    is_buyer: false,
    is_supplier: true,
    is_active: true,
    bank_account: null,
    bank_name: null,
    payment_term_days: null,
    ...overrides,
  };
}

describe("normalization and field readers", () => {
  it("normalizes codes, VAT numbers, and IBANs", () => {
    expect(normalizeCode(" 9000-0001 ")).toBe("90000001");
    expect(normalizeCode(null)).toBe("");
    expect(normalizeVatNo("ee 900-000-001")).toBe("EE900000001");
    expect(normalizeIban("ee00 1100 0011-2233 4455")).toBe("EE001100001122334455");
  });

  it("reads both typed and raw RIK client fields", () => {
    const raw = makeClient({
      id: 1,
      name: "Raw Co",
      reg_code: null,
      code: "90001111",
      vat_no: null,
      invoice_vat_no: "EE900011111",
      bank_account: null,
      bank_account_no: "EE001100001100001100",
      country_code: null,
      cl_code_country: "EST",
    });
    expect(readClientRegCode(raw)).toBe("90001111");
    expect(readClientVatNo(raw)).toBe("EE900011111");
    expect(readClientIban(raw)).toBe("EE001100001100001100");
    expect(readClientCountryCode(raw)).toBe("EST");

    const empty = makeClient({ id: 2, name: "Empty", country_code: null });
    expect(readClientRegCode(empty)).toBe("");
    expect(readClientVatNo(empty)).toBe("");
    expect(readClientIban(empty)).toBe("");
    expect(readClientCountryCode(empty)).toBe("");
  });

  it("strips legal forms and handles edge cases", () => {
    expect(stripLegalForms("Põhja Pilv OÜ")).toBe("põhja pilv");
    expect(stripLegalForms("AS Lääne Logistika")).toBe("lääne logistika");
    expect(stripLegalForms("Nordic SaaS GmbH.")).toBe("nordic saas");
    expect(stripLegalForms("Global Cloud, Inc.")).toBe("global cloud");
    expect(stripLegalForms("AS")).toBe("as");
    expect(stripLegalForms("   ")).toBe("");
    expect(stripLegalForms(null)).toBe("");
  });

  it("computes Levenshtein distance and name similarity", () => {
    expect(levenshteinDistance("cloud", "cloud")).toBe(0);
    expect(levenshteinDistance("", "abc")).toBe(3);
    expect(levenshteinDistance("abc", "")).toBe(3);
    expect(levenshteinDistance("kitten", "sitting")).toBe(3);
    expect(levenshteinDistance("abcdef", "abc")).toBe(3);

    expect(nameSimilarity("Põhja Pilv OÜ", "Põhja Pilv")).toBe(1);
    expect(nameSimilarity("Põhja Pilv OÜ", "Põhja Pilve OÜ")).toBeGreaterThan(0.85);
    expect(nameSimilarity("Nordic Cloud", "Nordic Cloud Services OÜ")).toBeGreaterThan(0.85);
    expect(nameSimilarity("", "Acme")).toBe(0);
    expect(nameSimilarity("Alpha", "Zebra")).toBeLessThan(0.5);
  });
});

describe("own-company exclusion", () => {
  it("extracts own VAT, reg code, IBANs, and names from company data", () => {
    const own = extractOwnCompanyIdentity(
      { vat_number: "EE 900000099", reg_code: "90000099" },
      [
        {
          account_name_est: "Main",
          account_no: "EE009900009900009900",
          iban_code: "EE00 9900 0099 0000 9900",
          beneficiary_name: "My Own Company OÜ",
        },
        {
          account_name_est: "Second",
          account_no: "EE008800008800008800",
        },
      ],
      { invoice_company_name: "My Own Company OÜ", company_name: "Alt Own Brand AS" },
    );
    expect(own.vatNumbers).toEqual(["EE900000099"]);
    expect(own.regCodes).toEqual(["90000099"]);
    expect(own.ibans).toEqual(["EE009900009900009900", "EE008800008800008800"]);
    expect(own.names).toEqual(["my own company", "alt own brand"]);

    expect(extractOwnCompanyIdentity(null, null)).toEqual({
      vatNumbers: [],
      regCodes: [],
      ibans: [],
      names: [],
    });
  });

  it("identifies own company clients by VAT, reg code, IBAN, or name", () => {
    const own = {
      vatNumbers: ["EE900000099"],
      regCodes: ["90000099"],
      ibans: ["EE009900009900009900"],
      names: ["my own company"],
    };
    expect(isOwnCompanyClient(makeClient({ id: 1, name: "A", vat_no: "EE900000099" }), own)).toBe(
      true,
    );
    expect(isOwnCompanyClient(makeClient({ id: 2, name: "B", reg_code: "90000099" }), own)).toBe(
      true,
    );
    expect(
      isOwnCompanyClient(
        makeClient({ id: 3, name: "C", bank_account: "EE009900009900009900" }),
        own,
      ),
    ).toBe(true);
    expect(isOwnCompanyClient(makeClient({ id: 5, name: "My Own Company AS" }), own)).toBe(true);
    expect(isOwnCompanyClient(makeClient({ id: 4, name: "D", reg_code: "90000001" }), own)).toBe(
      false,
    );
  });

  it("excludes own company from matches and warns on own-company input identifiers and name", () => {
    const own = {
      vatNumbers: ["EE900000099"],
      regCodes: ["90000099"],
      ibans: ["EE009900009900009900"],
      names: ["my own company"],
    };
    const clients = [
      makeClient({
        id: 100,
        name: "My Own Company OÜ",
        reg_code: "90000099",
        vat_no: "EE900000099",
        bank_account: "EE009900009900009900",
      }),
      makeClient({
        id: 201,
        name: "Põhja Pilv OÜ",
        reg_code: "90000001",
      }),
    ];

    const res = resolveSupplierMatch(
      {
        reg_code: "90000099",
        vat_no: "EE900000099",
        iban: "EE009900009900009900",
        name: "Põhja Pilv",
      },
      clients,
      own,
    );
    expect(res.status).toBe("matched");
    expect(res.method).toBe("name");
    expect(res.match?.id).toBe(201);
    expect(res.excluded_own_company_ids).toEqual([100]);
    expect(res.warnings).toHaveLength(3);

    const ownNameOnly = resolveSupplierMatch({ name: "My Own Company OÜ" }, clients, own);
    expect(ownNameOnly.status).toBe("not_found");
    expect(ownNameOnly.warnings).toContain(
      "Ignored input name because it matches your own company.",
    );
  });
});

describe("resolveSupplierMatch precedence and thresholds", () => {
  const pool = [
    makeClient({
      id: 1,
      name: "Reg Match OÜ",
      reg_code: "90000001",
      vat_no: "EE900000001",
      bank_account: "EE001100001122334455",
    }),
    makeClient({
      id: 2,
      name: "Vat Match OÜ",
      reg_code: "90000002",
      vat_no: "EE900000002",
      bank_account: "EE002200002233445566",
    }),
    makeClient({
      id: 3,
      name: "Iban Match OÜ",
      reg_code: "90000003",
      vat_no: "EE900000003",
      bank_account: "EE003300003344556677",
    }),
    makeClient({
      id: 4,
      name: "Keskus Kontor AS",
      reg_code: "90000004",
    }),
  ];

  it("enforces strict precedence: reg_code > vat_no > iban > name", () => {
    const byReg = resolveSupplierMatch(
      {
        reg_code: "90000001",
        vat_no: "EE900000002",
        iban: "EE003300003344556677",
        name: "Keskus Kontor",
      },
      pool,
    );
    expect(byReg).toMatchObject({ status: "matched", method: "reg_code", confidence: 1 });
    expect(byReg.match?.id).toBe(1);

    const byVat = resolveSupplierMatch(
      {
        reg_code: "99999999",
        vat_no: "ee 900000002",
        iban: "EE003300003344556677",
        name: "Keskus Kontor",
      },
      pool,
    );
    expect(byVat).toMatchObject({ status: "matched", method: "vat_no", confidence: 1 });
    expect(byVat.match?.id).toBe(2);

    const byIban = resolveSupplierMatch(
      {
        reg_code: "99999999",
        vat_no: "EE999999999",
        iban: "EE00 3300 0033 4455 6677",
        name: "Keskus Kontor",
      },
      pool,
    );
    expect(byIban).toMatchObject({ status: "matched", method: "iban", confidence: 1 });
    expect(byIban.match?.id).toBe(3);

    const byName = resolveSupplierMatch(
      {
        iban: "EE009999999999999999",
        name: "Keskus Kontor OÜ",
      },
      pool,
    );
    expect(byName).toMatchObject({ status: "matched", method: "name", confidence: 1 });
    expect(byName.match?.id).toBe(4);

    // Conflicting reg_code or vat_no downgrades a fuzzy name match to ambiguous with warnings
    const conflictingIds = resolveSupplierMatch(
      {
        reg_code: "99999999",
        vat_no: "EE999999999",
        name: "Reg Match OÜ",
      },
      pool,
    );
    expect(conflictingIds.status).toBe("ambiguous");
    expect(conflictingIds.method).toBe("name");
    expect(conflictingIds.match).toBeNull();
    expect(conflictingIds.candidates[0].client.id).toBe(1);
    expect(conflictingIds.warnings).toHaveLength(2);
    expect(conflictingIds.warnings[0]).toContain("conflicts with name-matched client #1");
    expect(conflictingIds.warnings[1]).toContain("conflicts with name-matched client #1");
  });

  it("returns ambiguous when multiple clients share an exact identifier", () => {
    const dupes = [
      makeClient({
        id: 10,
        name: "Dup A",
        reg_code: "90000010",
        is_supplier: false,
        is_active: true,
      }),
      makeClient({
        id: 11,
        name: "Dup B",
        reg_code: "90000010",
        is_supplier: true,
        is_active: false,
      }),
      makeClient({
        id: 12,
        name: "Dup C",
        reg_code: "90000010",
        is_supplier: true,
        is_active: true,
      }),
    ];
    const res = resolveSupplierMatch({ reg_code: "90000010" }, dupes);
    expect(res.status).toBe("ambiguous");
    expect(res.method).toBe("reg_code");
    expect(res.match).toBeNull();
    expect(res.candidates.map((c) => c.client.id)).toEqual([12, 11, 10]);
  });

  it("handles fuzzy name threshold, ambiguity margin, and clear winner", () => {
    const similarClients = [
      makeClient({ id: 20, name: "Baltic Cloud East OÜ" }),
      makeClient({ id: 21, name: "Baltic Cloud West OÜ" }),
    ];
    const ambiguous = resolveSupplierMatch({ name: "Baltic Cloud" }, similarClients);
    expect(ambiguous.status).toBe("ambiguous");
    expect(ambiguous.method).toBe("name");
    expect(ambiguous.match).toBeNull();
    expect(ambiguous.candidates).toHaveLength(2);

    const clearWinnerPool = [
      makeClient({ id: 30, name: "Põhja Pilv OÜ" }),
      makeClient({ id: 31, name: "Põhja Pilv Teenused OÜ" }),
    ];
    const clear = resolveSupplierMatch({ name: "Põhja Pilv" }, clearWinnerPool);
    expect(clear.status).toBe("matched");
    expect(clear.match?.id).toBe(30);
    expect(clear.candidates).toHaveLength(2);

    const notFound = resolveSupplierMatch({ name: "Completely Different Co" }, similarClients);
    expect(notFound).toMatchObject({
      status: "not_found",
      method: null,
      confidence: 0,
      match: null,
      candidates: [],
    });

    const strictNotFound = resolveSupplierMatch(
      { name: "Baltic Cloud", name_threshold: 0.99 },
      similarClients,
    );
    expect(strictNotFound.status).toBe("not_found");
  });

  it("tie-breaks identical scores by id ascending", () => {
    const same = [
      makeClient({ id: 50, name: "Same Name OÜ" }),
      makeClient({ id: 40, name: "Same Name AS" }),
    ];
    const res = resolveSupplierMatch({ name: "Same Name" }, same);
    expect(res.status).toBe("ambiguous");
    expect(res.candidates.map((c) => c.client.id)).toEqual([40, 50]);
  });
  it("covers reversed token order, empty bank accounts, and candidate sort orders", () => {
    expect(nameSimilarity("Nordic Cloud Services OÜ", "Nordic Cloud")).toBeGreaterThan(0.85);
    const own = extractOwnCompanyIdentity({}, [{ account_name_est: "Empty", account_no: "" }]);
    expect(own.ibans).toEqual([]);

    const dupes = [
      makeClient({ id: 1, name: "A", reg_code: "90000099", is_supplier: true, is_active: true }),
      makeClient({ id: 2, name: "B", reg_code: "90000099", is_supplier: false, is_active: false }),
      makeClient({ id: 3, name: "C", reg_code: "90000099", is_supplier: true, is_active: false }),
    ];
    const res = resolveSupplierMatch({ reg_code: "90000099" }, dupes);
    expect(res.candidates.map((c) => c.client.id)).toEqual([1, 3, 2]);
  });
});
