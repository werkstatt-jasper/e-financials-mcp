import { describe, expect, it } from "vitest";
import {
  classifySupplierJurisdiction,
  detectReverseCharge,
  REVERSED_VAT_EU_INTRA_COMMUNITY,
  REVERSED_VAT_NON_EU,
} from "./reverse-charge.js";

describe("classifySupplierJurisdiction", () => {
  it("classifies EE, EU, non-EU, and unknown from country code or VAT prefix", () => {
    expect(classifySupplierJurisdiction("EE", null)).toEqual({ jurisdiction: "EE", code: "EE" });
    expect(classifySupplierJurisdiction("EST", null)).toEqual({ jurisdiction: "EE", code: "EST" });
    expect(classifySupplierJurisdiction("DE", null)).toEqual({ jurisdiction: "EU", code: "DE" });
    expect(classifySupplierJurisdiction("FIN", null)).toEqual({ jurisdiction: "EU", code: "FIN" });
    expect(classifySupplierJurisdiction("US", null)).toEqual({
      jurisdiction: "NON_EU",
      code: "US",
    });
    expect(classifySupplierJurisdiction(null, "EL123456789")).toEqual({
      jurisdiction: "EU",
      code: "EL",
    });
    expect(classifySupplierJurisdiction(null, "EE900000001")).toEqual({
      jurisdiction: "EE",
      code: "EE",
    });
    expect(classifySupplierJurisdiction(null, "CH900000")).toEqual({
      jurisdiction: "NON_EU",
      code: "CH",
    });
    expect(classifySupplierJurisdiction(null, "12345")).toEqual({
      jurisdiction: "UNKNOWN",
      code: null,
    });
    expect(classifySupplierJurisdiction(null, null)).toEqual({
      jurisdiction: "UNKNOWN",
      code: null,
    });
  });
});

describe("detectReverseCharge precedence and reasons", () => {
  it("1. keeps supplier-history reversed_vat_id over phrase and foreign defaults", () => {
    const res = detectReverseCharge({
      historyReversedVatId: REVERSED_VAT_NON_EU,
      text: "VAT reverse charge applies",
      supplierCountryCode: "DE",
      isCompanyVatRegistered: true,
    });
    expect(res.reversed_vat_id).toBe(REVERSED_VAT_NON_EU);
    expect(res.source).toBe("supplier_history");
    expect(res.reason).toContain("confirmed supplier invoice history");
  });

  it("2. matches explicit reverse-charge phrases in EN, ET, and DE", () => {
    const euPhrase = detectReverseCharge({
      text: "Monthly SaaS subscription — VAT reverse charge (Article 196)",
      supplierCountryCode: "DE",
      isCompanyVatRegistered: true,
    });
    expect(euPhrase.reversed_vat_id).toBe(REVERSED_VAT_EU_INTRA_COMMUNITY);
    expect(euPhrase.source).toBe("explicit_phrase");
    expect(euPhrase.matched_phrase?.toLowerCase()).toContain("reverse charge");
    expect(euPhrase.reason).toContain("KMD line 4");

    const nonEuPhrase = detectReverseCharge({
      text: "Cloud infrastructure — pöördmaksustamine",
      supplierCountryCode: "US",
      isCompanyVatRegistered: true,
    });
    expect(nonEuPhrase.reversed_vat_id).toBe(REVERSED_VAT_NON_EU);
    expect(nonEuPhrase.source).toBe("explicit_phrase");
    expect(nonEuPhrase.reason).toContain("KMD line 7");

    const unknownJurisdictionPhrase = detectReverseCharge({
      text: "Steuerschuldnerschaft des Leistungsempfängers",
      isCompanyVatRegistered: false,
    });
    expect(unknownJurisdictionPhrase.reversed_vat_id).toBe(REVERSED_VAT_EU_INTRA_COMMUNITY);
    expect(unknownJurisdictionPhrase.source).toBe("explicit_phrase");
    expect(unknownJurisdictionPhrase.reason).toContain("unknown");

    const domesticPhrase = detectReverseCharge({
      text: "Consulting on VAT reverse charge rules",
      supplierCountryCode: "EE",
      isCompanyVatRegistered: true,
    });
    expect(domesticPhrase.reversed_vat_id).toBeNull();
    expect(domesticPhrase.source).toBe("none");
    expect(domesticPhrase.matched_phrase?.toLowerCase()).toContain("reverse charge");
    expect(domesticPhrase.reason).toContain("domestic Estonian");
  });

  it("2b. keeps confirmed supplier history with null reversed_vat_id over foreign default", () => {
    const res = detectReverseCharge({
      historyReversedVatId: null,
      hasConfirmedHistory: true,
      text: "Hotel accommodation Berlin",
      supplierCountryCode: "DE",
      isCompanyVatRegistered: true,
    });
    expect(res.reversed_vat_id).toBeNull();
    expect(res.source).toBe("supplier_history");
    expect(res.reason).toContain("no reverse charge applied historically");
  });

  it("3. defaults foreign suppliers when company is VAT-registered", () => {
    const euDefault = detectReverseCharge({
      text: "Software license",
      supplierCountryCode: "FI",
      isCompanyVatRegistered: true,
    });
    expect(euDefault.reversed_vat_id).toBe(REVERSED_VAT_EU_INTRA_COMMUNITY);
    expect(euDefault.source).toBe("foreign_supplier_default");
    expect(euDefault.reason).toContain("EU supplier (FI)");

    const nonEuDefault = detectReverseCharge({
      text: "API usage",
      supplierCountryCode: "US",
      isCompanyVatRegistered: true,
    });
    expect(nonEuDefault.reversed_vat_id).toBe(REVERSED_VAT_NON_EU);
    expect(nonEuDefault.source).toBe("foreign_supplier_default");
    expect(nonEuDefault.reason).toContain("non-EU supplier (US)");
  });

  it("4. returns none with clear reasons when not applicable", () => {
    const notVatReg = detectReverseCharge({
      supplierCountryCode: "DE",
      isCompanyVatRegistered: false,
    });
    expect(notVatReg.reversed_vat_id).toBeNull();
    expect(notVatReg.source).toBe("none");
    expect(notVatReg.reason).toContain("not VAT-registered");

    const domestic = detectReverseCharge({
      supplierCountryCode: "EE",
      isCompanyVatRegistered: true,
    });
    expect(domestic.reversed_vat_id).toBeNull();
    expect(domestic.source).toBe("none");
    expect(domestic.reason).toContain("domestic Estonian");

    const unknown = detectReverseCharge({
      text: "   ",
      isCompanyVatRegistered: true,
    });
    expect(unknown.reversed_vat_id).toBeNull();
    expect(unknown.source).toBe("none");
    expect(unknown.reason).toContain("No reverse-charge");
  });
});
