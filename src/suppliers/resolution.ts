import type { BankAccounts, VatInfo } from "../types/accounts.js";
import type { Client } from "../types/clients.js";

/** Raw client record as returned by RIK /v1/clients (may use typed or raw OpenAPI field names). */
export type ClientRecord = Client & {
  code?: string | null;
  invoice_vat_no?: string | null;
  bank_account_no?: string | null;
  cl_code_country?: string | null;
};

export interface OwnCompanyIdentity {
  vatNumbers: string[];
  regCodes: string[];
  ibans: string[];
  names?: string[];
}

export interface SupplierResolveInput {
  reg_code?: string;
  vat_no?: string;
  iban?: string;
  name?: string;
  name_threshold?: number;
}

export type SupplierMatchMethod = "reg_code" | "vat_no" | "iban" | "name";

export interface SupplierCandidate {
  client: ClientRecord;
  method: SupplierMatchMethod;
  score: number;
}

export interface SupplierResolveResult {
  status: "matched" | "ambiguous" | "not_found";
  method: SupplierMatchMethod | null;
  confidence: number;
  match: ClientRecord | null;
  candidates: SupplierCandidate[];
  excluded_own_company_ids: number[];
  warnings: string[];
}

export const DEFAULT_FUZZY_NAME_THRESHOLD = 0.78;
export const NAME_AMBIGUITY_MARGIN = 0.05;

/** Common Estonian and international legal-form tokens stripped during fuzzy name comparison. */
const LEGAL_FORM_TOKENS = new Set([
  "ou",
  "oü",
  "osauhing",
  "osaühing",
  "as",
  "aktsiaselts",
  "mtu",
  "mtü",
  "mittetulundusuhing",
  "mittetulundusühing",
  "fie",
  "tu",
  "tü",
  "uu",
  "uü",
  "sa",
  "sihtasutus",
  "oy",
  "oyj",
  "ab",
  "gmbh",
  "ag",
  "ug",
  "kg",
  "ltd",
  "limited",
  "llc",
  "inc",
  "corp",
  "corporation",
  "plc",
  "bv",
  "nv",
  "sarl",
  "sas",
  "sia",
  "uab",
  "sro",
  "sp",
  "zoo",
]);

export function readClientRegCode(client: ClientRecord): string {
  return (client.reg_code ?? client.code ?? "").trim();
}

export function readClientVatNo(client: ClientRecord): string {
  return (client.vat_no ?? client.invoice_vat_no ?? "").trim();
}

export function readClientIban(client: ClientRecord): string {
  return (client.bank_account ?? client.bank_account_no ?? "").trim();
}

export function readClientCountryCode(client: ClientRecord): string {
  return (client.country_code ?? client.cl_code_country ?? "").trim();
}

export function normalizeCode(value: string | null | undefined): string {
  return (value ?? "").replace(/[\s-]+/g, "").toUpperCase();
}

export function normalizeVatNo(value: string | null | undefined): string {
  return (value ?? "").replace(/[\s-]+/g, "").toUpperCase();
}

export function normalizeIban(value: string | null | undefined): string {
  return (value ?? "").replace(/[\s-]+/g, "").toUpperCase();
}

/**
 * Lowercase, strip punctuation, and remove common legal-form suffixes/prefixes
 * (e.g. OÜ, AS, GmbH, Ltd). Falls back to the punctuation-stripped name if
 * every token was a legal form.
 */
export function stripLegalForms(value: string | null | undefined): string {
  const cleaned = (value ?? "")
    .toLowerCase()
    .replace(/[.,;:'"()[\]{}&/-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return "";
  }
  const tokens = cleaned.split(" ").filter((token) => !LEGAL_FORM_TOKENS.has(token));
  return tokens.length > 0 ? tokens.join(" ") : cleaned;
}

/** Standard Levenshtein edit distance using O(min(m, n)) space. */
export function levenshteinDistance(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (a.length === 0) {
    return b.length;
  }
  if (b.length === 0) {
    return a.length;
  }

  let prev = a;
  let next = b;
  if (prev.length > next.length) {
    prev = b;
    next = a;
  }

  const m = prev.length;
  const n = next.length;
  let previousRow = new Array<number>(m + 1);
  let currentRow = new Array<number>(m + 1);

  for (let i = 0; i <= m; i++) {
    previousRow[i] = i;
  }

  for (let j = 1; j <= n; j++) {
    currentRow[0] = j;
    const chNext = next.charCodeAt(j - 1);
    for (let i = 1; i <= m; i++) {
      const cost = prev.charCodeAt(i - 1) === chNext ? 0 : 1;
      const del = previousRow[i] + 1;
      const ins = currentRow[i - 1] + 1;
      const sub = previousRow[i - 1] + cost;
      currentRow[i] = Math.min(del, ins, sub);
    }
    const swap = previousRow;
    previousRow = currentRow;
    currentRow = swap;
  }

  return previousRow[m];
}

/**
 * Compute similarity in [0, 1] between two company names after stripping legal forms.
 * Uses Levenshtein similarity plus a whole-token containment score when one name's
 * tokens are a subset of the other's (for short vs. full trading names).
 */
export function nameSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const na = stripLegalForms(a);
  const nb = stripLegalForms(b);
  if (!na || !nb) {
    return 0;
  }
  if (na === nb) {
    return 1;
  }

  const maxLen = Math.max(na.length, nb.length);
  const levScore = 1 - levenshteinDistance(na, nb) / maxLen;

  const tokensA = na.split(" ");
  const tokensB = nb.split(" ");
  const [shorter, longer] =
    tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];
  const longerSet = new Set(longer);
  const shorterJoined = shorter.join(" ");
  const longerJoined = longer.join(" ");

  let containmentScore = 0;
  if (shorterJoined.length >= 4 && shorter.every((t) => longerSet.has(t))) {
    containmentScore = 0.8 + 0.15 * (shorterJoined.length / longerJoined.length);
  }

  return Math.round(Math.max(levScore, containmentScore) * 10_000) / 10_000;
}

/** Build own-company identifiers from /v1/vat_info, /v1/bank_accounts, and /v1/invoice_info data. */
export function extractOwnCompanyIdentity(
  vatInfo?: (Partial<VatInfo> & { reg_code?: string | null; code?: string | null }) | null,
  bankAccounts?: BankAccounts[] | null,
  invoiceInfo?: { invoice_company_name?: string | null; company_name?: string | null } | null,
): OwnCompanyIdentity {
  const vatSet = new Set<string>();
  const regSet = new Set<string>();
  const ibanSet = new Set<string>();
  const nameSet = new Set<string>();

  const vat = normalizeVatNo(vatInfo?.vat_number);
  if (vat) {
    vatSet.add(vat);
  }
  const reg = normalizeCode(vatInfo?.reg_code ?? vatInfo?.code);
  if (reg) {
    regSet.add(reg);
  }
  for (const acc of bankAccounts ?? []) {
    const iban = normalizeIban(acc.iban_code ?? acc.account_no);
    if (iban) {
      ibanSet.add(iban);
    }
    const beneficiary = stripLegalForms(acc.beneficiary_name);
    if (beneficiary) {
      nameSet.add(beneficiary);
    }
  }
  for (const rawName of [invoiceInfo?.invoice_company_name, invoiceInfo?.company_name]) {
    const normalized = stripLegalForms(rawName);
    if (normalized) {
      nameSet.add(normalized);
    }
  }

  return {
    vatNumbers: [...vatSet],
    regCodes: [...regSet],
    ibans: [...ibanSet],
    names: [...nameSet],
  };
}

/** True when a name matches the user's own company name after stripping legal forms. */
export function isOwnCompanyName(
  name: string | null | undefined,
  own: OwnCompanyIdentity,
): boolean {
  const normalized = stripLegalForms(name);
  return Boolean(normalized && own.names?.includes(normalized));
}

/** True when a client record matches the user's own company by VAT, registry code, IBAN, or name. */
export function isOwnCompanyClient(client: ClientRecord, own: OwnCompanyIdentity): boolean {
  const vat = normalizeVatNo(readClientVatNo(client));
  if (vat && own.vatNumbers.includes(vat)) {
    return true;
  }
  const reg = normalizeCode(readClientRegCode(client));
  if (reg && own.regCodes.includes(reg)) {
    return true;
  }
  const iban = normalizeIban(readClientIban(client));
  if (iban && own.ibans.includes(iban)) {
    return true;
  }
  if (isOwnCompanyName(client.name, own)) {
    return true;
  }
  return false;
}

function compareCandidates(a: SupplierCandidate, b: SupplierCandidate): number {
  if (b.score !== a.score) {
    return b.score - a.score;
  }
  const aSup = a.client.is_supplier ? 1 : 0;
  const bSup = b.client.is_supplier ? 1 : 0;
  if (bSup !== aSup) {
    return bSup - aSup;
  }
  const aAct = a.client.is_active === false ? 0 : 1;
  const bAct = b.client.is_active === false ? 0 : 1;
  if (bAct !== aAct) {
    return bAct - aAct;
  }
  return a.client.id - b.client.id;
}

function resolveExactField(
  method: "reg_code" | "vat_no" | "iban",
  matches: ClientRecord[],
  excludedOwnIds: number[],
  warnings: string[],
): SupplierResolveResult | null {
  if (matches.length === 0) {
    return null;
  }
  const candidates = matches
    .map((client): SupplierCandidate => ({ client, method, score: 1 }))
    .sort(compareCandidates);
  if (candidates.length === 1) {
    return {
      status: "matched",
      method,
      confidence: 1,
      match: candidates[0].client,
      candidates,
      excluded_own_company_ids: excludedOwnIds,
      warnings,
    };
  }
  return {
    status: "ambiguous",
    method,
    confidence: 1,
    match: null,
    candidates,
    excluded_own_company_ids: excludedOwnIds,
    warnings,
  };
}

/**
 * Resolve a supplier against existing clients with strict precedence:
 *   1. Estonian registry code (reg_code)
 *   2. VAT number (vat_no)
 *   3. IBAN (iban)
 *   4. Fuzzy name (legal forms stripped, Levenshtein + token containment)
 *
 * Excludes clients matching the user's own company identity.
 */
export function resolveSupplierMatch(
  input: SupplierResolveInput,
  clients: ClientRecord[],
  own: OwnCompanyIdentity = { vatNumbers: [], regCodes: [], ibans: [] },
): SupplierResolveResult {
  const excludedOwnIds: number[] = [];
  const eligible: ClientRecord[] = [];
  for (const c of clients) {
    if (isOwnCompanyClient(c, own)) {
      excludedOwnIds.push(c.id);
    } else {
      eligible.push(c);
    }
  }

  const warnings: string[] = [];

  // 1. Registry code
  const regCode = normalizeCode(input.reg_code);
  if (regCode) {
    if (own.regCodes.includes(regCode)) {
      warnings.push("Ignored input reg_code because it matches your own company.");
    } else {
      const regMatches = eligible.filter((c) => normalizeCode(readClientRegCode(c)) === regCode);
      const exact = resolveExactField("reg_code", regMatches, excludedOwnIds, warnings);
      if (exact) {
        return exact;
      }
    }
  }

  // 2. VAT number
  const vatNo = normalizeVatNo(input.vat_no);
  if (vatNo) {
    if (own.vatNumbers.includes(vatNo)) {
      warnings.push("Ignored input vat_no because it matches your own company.");
    } else {
      const vatMatches = eligible.filter((c) => normalizeVatNo(readClientVatNo(c)) === vatNo);
      const exact = resolveExactField("vat_no", vatMatches, excludedOwnIds, warnings);
      if (exact) {
        return exact;
      }
    }
  }

  // 3. IBAN
  const iban = normalizeIban(input.iban);
  if (iban) {
    if (own.ibans.includes(iban)) {
      warnings.push("Ignored input iban because it matches your own company.");
    } else {
      const ibanMatches = eligible.filter((c) => normalizeIban(readClientIban(c)) === iban);
      const exact = resolveExactField("iban", ibanMatches, excludedOwnIds, warnings);
      if (exact) {
        return exact;
      }
    }
  }

  // 4. Fuzzy name
  const threshold = input.name_threshold ?? DEFAULT_FUZZY_NAME_THRESHOLD;
  if (input.name?.trim()) {
    if (isOwnCompanyName(input.name, own)) {
      warnings.push("Ignored input name because it matches your own company.");
    } else {
      const scored: SupplierCandidate[] = [];
      for (const c of eligible) {
        const score = nameSimilarity(input.name, c.name);
        if (score >= threshold) {
          scored.push({ client: c, method: "name", score });
        }
      }
      scored.sort(compareCandidates);

      if (scored.length > 0) {
        const top = scored[0];
        const topCandidates = scored.slice(0, 5);
        const closeRunnerUp =
          scored.length > 1 && top.score - scored[1].score < NAME_AMBIGUITY_MARGIN;

        let idConflict = false;
        if (!closeRunnerUp) {
          const clientReg = normalizeCode(readClientRegCode(top.client));
          if (regCode && !own.regCodes.includes(regCode) && clientReg && clientReg !== regCode) {
            warnings.push(
              `Input reg_code "${regCode}" conflicts with name-matched client #${top.client.id} ("${top.client.name}", reg_code "${clientReg}").`,
            );
            idConflict = true;
          }
          const clientVat = normalizeVatNo(readClientVatNo(top.client));
          if (vatNo && !own.vatNumbers.includes(vatNo) && clientVat && clientVat !== vatNo) {
            warnings.push(
              `Input vat_no "${vatNo}" conflicts with name-matched client #${top.client.id} ("${top.client.name}", vat_no "${clientVat}").`,
            );
            idConflict = true;
          }
        }

        if (closeRunnerUp || idConflict) {
          return {
            status: "ambiguous",
            method: "name",
            confidence: top.score,
            match: null,
            candidates: topCandidates,
            excluded_own_company_ids: excludedOwnIds,
            warnings,
          };
        }
        return {
          status: "matched",
          method: "name",
          confidence: top.score,
          match: top.client,
          candidates: topCandidates,
          excluded_own_company_ids: excludedOwnIds,
          warnings,
        };
      }
    }
  }

  return {
    status: "not_found",
    method: null,
    confidence: 0,
    match: null,
    candidates: [],
    excluded_own_company_ids: excludedOwnIds,
    warnings,
  };
}
