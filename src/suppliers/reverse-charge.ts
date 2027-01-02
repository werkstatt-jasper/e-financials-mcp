/**
 * Reverse-charge auto-detection for purchase invoice booking suggestions.
 *
 * RIK e-Financials reversed_vat_id codes (KMD VAT declaration lines):
 *   - 4: Intra-community EU acquisition (KMD line 4)
 *   - 7: Non-EU reverse-charge purchase (KMD line 7)
 */

export const REVERSED_VAT_EU_INTRA_COMMUNITY = 4;
export const REVERSED_VAT_NON_EU = 7;

export type SupplierJurisdiction = "EE" | "EU" | "NON_EU" | "UNKNOWN";

export type ReverseChargeSource =
  | "supplier_history"
  | "explicit_phrase"
  | "foreign_supplier_default"
  | "none";

export interface ReverseChargeInput {
  /** reversed_vat_id from the winning confirmed purchase-invoice history line, if any. */
  historyReversedVatId?: number | null;
  /** True when the supplier has confirmed purchase-invoice history (even if reversed_vat_id was null). */
  hasConfirmedHistory?: boolean;
  /** Invoice description or extracted text to scan for explicit reverse-charge wording. */
  text?: string | null;
  /** Supplier country code (2-letter ISO or 3-letter RIK code). */
  supplierCountryCode?: string | null;
  /** Supplier VAT number (used as fallback to infer jurisdiction). */
  supplierVatNo?: string | null;
  /** True when the user's own company is VAT-registered (/v1/vat_info). */
  isCompanyVatRegistered: boolean;
}

export interface ReverseChargeDecision {
  reversed_vat_id: number | null;
  source: ReverseChargeSource;
  reason: string;
  matched_phrase?: string;
}

const ESTONIA_CODES = new Set(["EE", "EST"]);

/** EU-27 member states excluding Estonia (2-letter ISO, VAT prefix EL, and 3-letter RIK codes). */
const OTHER_EU_CODES = new Set([
  "AT",
  "AUT",
  "BE",
  "BEL",
  "BG",
  "BGR",
  "CY",
  "CYP",
  "CZ",
  "CZE",
  "DE",
  "DEU",
  "DK",
  "DNK",
  "EL",
  "ES",
  "ESP",
  "FI",
  "FIN",
  "FR",
  "FRA",
  "GR",
  "GRC",
  "HR",
  "HRV",
  "HU",
  "HUN",
  "IE",
  "IRL",
  "IT",
  "ITA",
  "LT",
  "LTU",
  "LU",
  "LUX",
  "LV",
  "LVA",
  "MT",
  "MLT",
  "NL",
  "NLD",
  "PL",
  "POL",
  "PT",
  "PRT",
  "RO",
  "ROU",
  "SE",
  "SWE",
  "SI",
  "SVN",
  "SK",
  "SVK",
]);

/** Explicit reverse-charge phrases in English, Estonian, and German. */
const REVERSE_CHARGE_PATTERNS: readonly RegExp[] = [
  /\bvat\s+reverse[-\s]?charge\b/i,
  /\breverse[-\s]?charge\b/i,
  /\barticle\s+196\b/i,
  /\bart\.?\s*196\b/i,
  /\bcustomer\s+to\s+account\s+for\s+vat\b/i,
  /\bvat\s+to\s+be\s+accounted\s+for\s+by\s+the\s+recipient\b/i,
  /\btax\s+shifted\b/i,
  /\bp[öo][öo]rdmaksustamine\b/i,
  /\bp[öo][öo]rdmaks\b/i,
  /\bk[äa]ibemaksukohustus\s+l[äa]heb\s+[üu]le\s+ostjale\b/i,
  /\bsteuerschuldnerschaft\s+des\s+leistungsempf[äa]ngers\b/i,
  /\bumkehr\s+der\s+steuerschuldnerschaft\b/i,
];

function normalizeCountry(code: string | null | undefined): string {
  return (code ?? "").trim().toUpperCase();
}

function vatCountryPrefix(vatNo: string | null | undefined): string {
  const cleaned = (vatNo ?? "").replace(/[\s-]+/g, "").toUpperCase();
  const match = cleaned.match(/^([A-Z]{2})[A-Z0-9]/);
  return match ? match[1] : "";
}

/** Classify supplier jurisdiction from country code (preferred) or VAT prefix. */
export function classifySupplierJurisdiction(
  countryCode?: string | null,
  vatNo?: string | null,
): { jurisdiction: SupplierJurisdiction; code: string | null } {
  const raw = normalizeCountry(countryCode) || vatCountryPrefix(vatNo);
  if (!raw) {
    return { jurisdiction: "UNKNOWN", code: null };
  }
  if (ESTONIA_CODES.has(raw)) {
    return { jurisdiction: "EE", code: raw };
  }
  if (OTHER_EU_CODES.has(raw)) {
    return { jurisdiction: "EU", code: raw };
  }
  return { jurisdiction: "NON_EU", code: raw };
}

function matchReverseChargePhrase(text: string | null | undefined): string | null {
  if (!text?.trim()) {
    return null;
  }
  for (const pattern of REVERSE_CHARGE_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return match[0];
    }
  }
  return null;
}

/**
 * Determine reverse-charge treatment with strict precedence:
 *   1. Supplier history value if already set
 *   2. Explicit reverse-charge phrase in provided text
 *   3. Foreign-supplier default when the company is VAT-registered
 *   4. None
 *
 * Every outcome carries a recorded reason string.
 */
export function detectReverseCharge(input: ReverseChargeInput): ReverseChargeDecision {
  // 1. Confirmed supplier history wins
  if (input.historyReversedVatId != null && input.historyReversedVatId > 0) {
    return {
      reversed_vat_id: input.historyReversedVatId,
      source: "supplier_history",
      reason: `Kept reversed_vat_id=${input.historyReversedVatId} from confirmed supplier invoice history.`,
    };
  }

  const { jurisdiction, code } = classifySupplierJurisdiction(
    input.supplierCountryCode,
    input.supplierVatNo,
  );

  // 2. Explicit reverse-charge phrase in text (never apply cross-border KMD 4/7 to domestic EE suppliers)
  const phrase = matchReverseChargePhrase(input.text);
  if (phrase) {
    if (jurisdiction === "EE") {
      return {
        reversed_vat_id: null,
        source: "none",
        matched_phrase: phrase,
        reason: `Matched reverse-charge phrase "${phrase}" in text, but supplier is domestic Estonian (${code}); cross-border KMD line 4/7 reverse charge does not apply.`,
      };
    }
    const reversedVatId =
      jurisdiction === "NON_EU" ? REVERSED_VAT_NON_EU : REVERSED_VAT_EU_INTRA_COMMUNITY;
    const label =
      jurisdiction === "NON_EU"
        ? `non-EU supplier (${code}) -> KMD line 7`
        : jurisdiction === "EU"
          ? `EU supplier (${code}) -> KMD line 4`
          : "supplier jurisdiction unknown -> defaulted to KMD line 4";
    return {
      reversed_vat_id: reversedVatId,
      source: "explicit_phrase",
      matched_phrase: phrase,
      reason: `Detected explicit reverse-charge phrase "${phrase}" in text (${label}; reversed_vat_id=${reversedVatId}).`,
    };
  }

  // Confirmed history without reverse charge outranks foreign-supplier defaults.
  if (input.hasConfirmedHistory) {
    return {
      reversed_vat_id: null,
      source: "supplier_history",
      reason:
        "Kept reversed_vat_id=null from confirmed supplier invoice history (no reverse charge applied historically).",
    };
  }

  // 3. Foreign-supplier default when company is VAT-registered and no confirmed history exists
  if (input.isCompanyVatRegistered) {
    if (jurisdiction === "EU") {
      return {
        reversed_vat_id: REVERSED_VAT_EU_INTRA_COMMUNITY,
        source: "foreign_supplier_default",
        reason: `Foreign EU supplier (${code}) and company is VAT-registered; defaulted to intra-community reverse charge (reversed_vat_id=${REVERSED_VAT_EU_INTRA_COMMUNITY}, KMD line 4).`,
      };
    }
    if (jurisdiction === "NON_EU") {
      return {
        reversed_vat_id: REVERSED_VAT_NON_EU,
        source: "foreign_supplier_default",
        reason: `Foreign non-EU supplier (${code}) and company is VAT-registered; defaulted to non-EU reverse charge (reversed_vat_id=${REVERSED_VAT_NON_EU}, KMD line 7).`,
      };
    }
  }

  // 4. None
  if (!input.isCompanyVatRegistered) {
    return {
      reversed_vat_id: null,
      source: "none",
      reason: "No reverse-charge history or phrase; company is not VAT-registered.",
    };
  }
  if (jurisdiction === "EE") {
    return {
      reversed_vat_id: null,
      source: "none",
      reason: "No reverse-charge history or phrase; domestic Estonian supplier.",
    };
  }
  return {
    reversed_vat_id: null,
    source: "none",
    reason: "No reverse-charge history, phrase, or foreign supplier country/VAT indicator.",
  };
}
