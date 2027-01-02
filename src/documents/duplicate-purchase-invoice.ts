import { normalizeName } from "../banking/match-score.js";
import type { EFinancialsClient } from "../client.js";
import { roundMoney } from "../money.js";
import type { Client } from "../types/clients.js";
import type { PurchaseInvoice } from "../types/invoice.js";

export const EXACT_AMOUNT_TOLERANCE = 0.01;
export const DEFAULT_AMOUNT_TOLERANCE = 1.0;
export const DEFAULT_DATE_WINDOW_DAYS = 7;
export const MAX_DATE_WINDOW_DAYS = 90;

export type DuplicateMatchLevel = "exact" | "likely" | "possible";

export interface DuplicateCandidate {
  level: DuplicateMatchLevel;
  reasons: string[];
  id: number;
  clients_id: number;
  supplier_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  gross_amount: number;
  currency: string | null;
  status: string;
  amount_diff: number;
  date_diff_days: number;
}

export interface DetectDuplicatePurchaseInvoiceInput {
  clients_id?: number;
  supplier_name?: string;
  supplier_reg_code?: string;
  invoice_number: string;
  gross_amount: number;
  invoice_date: string;
  amount_tolerance?: number;
  date_window_days?: number;
}

export interface DetectDuplicatePurchaseInvoiceResult {
  has_duplicates: boolean;
  highest_level: DuplicateMatchLevel | null;
  candidate_count: number;
  checked_count: number;
  query: {
    clients_id: number | null;
    supplier_name: string | null;
    supplier_reg_code: string | null;
    invoice_number: string;
    normalized_invoice_number: string;
    gross_amount: number;
    invoice_date: string;
    amount_tolerance: number;
    date_window_days: number;
  };
  candidates: DuplicateCandidate[];
}

/**
 * Normalise an invoice number for duplicate comparison: lowercase and strip
 * whitespace and common separators (-, /, _, ., #, :).
 */
export function normalizeInvoiceNumber(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s\-/_.,#:]+/g, "");
}

function parseYmdUtcMs(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

/** Shift a YYYY-MM-DD date by `deltaDays` in UTC. */
export function shiftYmdDays(ymd: string, deltaDays: number): string {
  const ms = parseYmdUtcMs(ymd) + deltaDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Absolute calendar-day difference between two YYYY-MM-DD dates. */
export function diffYmdDays(a: string, b: string): number {
  return Math.abs(Math.round((parseYmdUtcMs(a) - parseYmdUtcMs(b)) / 86_400_000));
}

const LEVEL_RANK: Record<DuplicateMatchLevel, number> = {
  exact: 3,
  likely: 2,
  possible: 1,
};

function supplierMatches(
  invoice: PurchaseInvoice,
  resolvedClientIds: ReadonlySet<number>,
  normalizedSupplierName: string,
): boolean {
  if (resolvedClientIds.size > 0 && resolvedClientIds.has(invoice.clients_id)) {
    return true;
  }
  if (!normalizedSupplierName) {
    return false;
  }
  const invName = normalizeName(invoice.client_name ?? invoice.supplier_name);
  if (!invName) {
    return false;
  }
  if (invName === normalizedSupplierName) {
    return true;
  }
  return (
    invName.length >= 4 &&
    normalizedSupplierName.length >= 4 &&
    (invName.includes(normalizedSupplierName) || normalizedSupplierName.includes(invName))
  );
}

export function evaluateDuplicateCandidate(
  invoice: PurchaseInvoice,
  params: {
    resolvedClientIds: ReadonlySet<number>;
    normalizedSupplierName: string;
    rawInvoiceNumber: string;
    normalizedInvoiceNumber: string;
    grossAmount: number;
    invoiceDate: string;
    amountTolerance: number;
    dateWindowDays: number;
  },
): DuplicateCandidate | null {
  if (invoice.status === "VOID") {
    return null;
  }

  const invDate = invoice.create_date ?? invoice.journal_date ?? invoice.invoice_date ?? null;
  if (!invDate) {
    return null;
  }
  const dateDiffDays = diffYmdDays(invDate, params.invoiceDate);
  if (dateDiffDays > params.dateWindowDays) {
    return null;
  }

  if (!supplierMatches(invoice, params.resolvedClientIds, params.normalizedSupplierName)) {
    return null;
  }

  const invNumber = invoice.number ?? invoice.invoice_no ?? null;
  const invNumberTrimLower = (invNumber ?? "").trim().toLowerCase();
  const invNumberNorm = normalizeInvoiceNumber(invNumber);
  const exactNumber =
    invNumberTrimLower !== "" &&
    invNumberTrimLower === params.rawInvoiceNumber.trim().toLowerCase();
  const normalizedNumber =
    !exactNumber &&
    invNumberNorm !== "" &&
    params.normalizedInvoiceNumber !== "" &&
    invNumberNorm === params.normalizedInvoiceNumber;
  const numberMatches = exactNumber || normalizedNumber;

  const invAmount = roundMoney(invoice.gross_price ?? invoice.total_amount ?? 0);
  const amountDiff = roundMoney(Math.abs(invAmount - params.grossAmount));
  const exactAmount = amountDiff <= EXACT_AMOUNT_TOLERANCE;
  const nearAmount = !exactAmount && amountDiff <= params.amountTolerance;
  const exactDate = dateDiffDays === 0;

  let level: DuplicateMatchLevel | null = null;
  if (numberMatches && exactAmount && exactDate) {
    level = "exact";
  } else if ((numberMatches && (exactAmount || nearAmount)) || (exactAmount && exactDate)) {
    level = "likely";
  } else if (numberMatches || exactAmount || nearAmount) {
    level = "possible";
  }

  if (!level) {
    return null;
  }

  const reasons: string[] = ["same_supplier"];
  if (exactNumber) {
    reasons.push("exact_invoice_number");
  } else if (normalizedNumber) {
    reasons.push("normalized_invoice_number");
  }
  if (exactAmount) {
    reasons.push("exact_amount");
  } else if (nearAmount) {
    reasons.push("near_amount");
  }
  if (exactDate) {
    reasons.push("exact_date");
  } else {
    reasons.push("within_date_window");
  }

  return {
    level,
    reasons,
    id: invoice.id,
    clients_id: invoice.clients_id,
    supplier_name: invoice.client_name ?? invoice.supplier_name ?? null,
    invoice_number: invNumber,
    invoice_date: invDate,
    gross_amount: invAmount,
    currency: invoice.cl_currencies_id,
    status: invoice.status,
    amount_diff: amountDiff,
    date_diff_days: dateDiffDays,
  };
}

export async function detectDuplicatePurchaseInvoice(
  client: EFinancialsClient,
  input: DetectDuplicatePurchaseInvoiceInput,
): Promise<DetectDuplicatePurchaseInvoiceResult> {
  const amountTolerance = input.amount_tolerance ?? DEFAULT_AMOUNT_TOLERANCE;
  const dateWindowDays = Math.min(
    input.date_window_days ?? DEFAULT_DATE_WINDOW_DAYS,
    MAX_DATE_WINDOW_DAYS,
  );
  const normalizedNumber = normalizeInvoiceNumber(input.invoice_number);
  const normalizedSupplierName = normalizeName(input.supplier_name);
  const resolvedClientIds = new Set<number>();
  if (input.clients_id !== undefined) {
    resolvedClientIds.add(input.clients_id);
  }

  if (input.supplier_reg_code && resolvedClientIds.size === 0) {
    const regNorm = input.supplier_reg_code.trim().toLowerCase();
    const clients = await client.getAllPages<Client>("/v1/clients");
    for (const c of clients) {
      if ((c.reg_code ?? "").trim().toLowerCase() === regNorm) {
        resolvedClientIds.add(c.id);
      }
    }
  }

  const startDate = shiftYmdDays(input.invoice_date, -dateWindowDays);
  const endDate = shiftYmdDays(input.invoice_date, dateWindowDays);
  const listParams: Record<string, string | number | boolean | undefined> = {
    start_date: startDate,
    end_date: endDate,
  };
  if (resolvedClientIds.size === 1) {
    listParams.clients_id = [...resolvedClientIds][0];
  }

  const invoices = await client.getAllPages<PurchaseInvoice>("/v1/purchase_invoices", listParams);

  const candidates: DuplicateCandidate[] = [];
  for (const inv of invoices) {
    const match = evaluateDuplicateCandidate(inv, {
      resolvedClientIds,
      normalizedSupplierName,
      rawInvoiceNumber: input.invoice_number,
      normalizedInvoiceNumber: normalizedNumber,
      grossAmount: input.gross_amount,
      invoiceDate: input.invoice_date,
      amountTolerance,
      dateWindowDays,
    });
    if (match) {
      candidates.push(match);
    }
  }

  candidates.sort(
    (a, b) =>
      LEVEL_RANK[b.level] - LEVEL_RANK[a.level] ||
      a.date_diff_days - b.date_diff_days ||
      a.amount_diff - b.amount_diff ||
      a.id - b.id,
  );

  return {
    has_duplicates: candidates.length > 0,
    highest_level: candidates[0]?.level ?? null,
    candidate_count: candidates.length,
    checked_count: invoices.length,
    query: {
      clients_id: input.clients_id ?? null,
      supplier_name: input.supplier_name ?? null,
      supplier_reg_code: input.supplier_reg_code ?? null,
      invoice_number: input.invoice_number,
      normalized_invoice_number: normalizedNumber,
      gross_amount: roundMoney(input.gross_amount),
      invoice_date: input.invoice_date,
      amount_tolerance: amountTolerance,
      date_window_days: dateWindowDays,
    },
    candidates,
  };
}
