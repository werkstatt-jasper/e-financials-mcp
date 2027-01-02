import { detectReverseCharge, type ReverseChargeDecision } from "../suppliers/reverse-charge.js";
import type { PurchaseInvoice } from "../types/invoice.js";
import { normalizeName } from "./match-score.js";

export interface BookingSuggestion {
  clients_id: number;
  client_name: string;
  purchase_article_id: number;
  purchase_accounts_dimensions_id?: number;
  vat_rate: number;
  vat_amount: number;
  vat_accounts_id?: number;
}

export interface PurchaseInvoiceHistoryItem {
  id?: number;
  custom_title?: string | null;
  cl_purchase_articles_id?: number | null;
  purchase_accounts_id?: number | null;
  purchase_accounts_dimensions_id?: number | null;
  vat_rate_dropdown?: string | null;
  vat_accounts_id?: number | null;
  vat_accounts_dimensions_id?: number | null;
  cl_vat_articles_id?: number | null;
  reversed_vat_id?: number | null;
}

export type PurchaseInvoiceWithItems = PurchaseInvoice & {
  notes?: string | null;
  items?: PurchaseInvoiceHistoryItem[];
};

export interface BookingLineTreatment {
  cl_purchase_articles_id: number | null;
  purchase_accounts_id: number | null;
  purchase_accounts_dimensions_id: number | null;
  vat_rate_dropdown: string | null;
  vat_accounts_id: number | null;
  vat_accounts_dimensions_id: number | null;
  cl_vat_articles_id: number | null;
  reversed_vat_id: number | null;
}

export interface SourceInvoiceRef {
  id: number;
  number: string | null;
  date: string | null;
  custom_title: string | null;
  similarity: number | null;
}

export interface AlternativeBookingPattern {
  treatment: BookingLineTreatment;
  sample_title: string | null;
  most_recent_date: string | null;
  invoice_count: number;
  source_invoice_ids: number[];
}

export interface DetailedBookingSuggestion {
  found: boolean;
  clients_id: number;
  client_name: string | null;
  selection_reason: "description_similarity" | "most_recent_confirmed" | "no_confirmed_history";
  similarity: number | null;
  suggestion: BookingLineTreatment | null;
  reverse_charge: ReverseChargeDecision;
  source_invoices: SourceInvoiceRef[];
  alternative_patterns: AlternativeBookingPattern[];
}

export interface DetailedBookingOptions {
  clients_id: number;
  description?: string | null;
  supplierCountryCode?: string | null;
  supplierVatNo?: string | null;
  isCompanyVatRegistered?: boolean;
  clientName?: string | null;
}

const DESCRIPTION_SIMILARITY_THRESHOLD = 0.25;
const DESCRIPTION_TIE_MARGIN = 0.05;

function invoiceSortKey(inv: PurchaseInvoice): string {
  return inv.create_date ?? inv.invoice_date ?? "";
}

function sortConfirmedDescending<T extends PurchaseInvoice>(purchases: T[]): T[] {
  return purchases
    .filter((p) => p.status === "CONFIRMED")
    .sort((a, b) => {
      const cmp = invoiceSortKey(b).localeCompare(invoiceSortKey(a));
      return cmp !== 0 ? cmp : b.id - a.id;
    });
}

function resolveVatAmount(inv: PurchaseInvoice, vatRate: number, gross: number): number {
  if (inv.vat_price != null) {
    return inv.vat_price;
  }
  if (inv.vat_amount != null) {
    return inv.vat_amount;
  }
  if (vatRate > 0) {
    return gross - gross / (1 + vatRate / 100);
  }
  return 0;
}

function resolveClientName(inv: PurchaseInvoice, fallback: string): string {
  return inv.client_name ?? inv.supplier_name ?? fallback;
}

/**
 * Suggest booking fields from the most recent confirmed purchase invoice
 * for the same supplier (by clients_id or normalized name).
 */
export function suggestBookingFromHistory(
  counterpartyName: string,
  clientsId: number | null | undefined,
  purchases: PurchaseInvoice[],
): BookingSuggestion | null {
  const name = normalizeName(counterpartyName);
  const confirmed = sortConfirmedDescending(purchases);

  for (const inv of confirmed) {
    const invName = normalizeName(inv.client_name ?? inv.supplier_name);
    const idMatch = clientsId != null && inv.clients_id === clientsId;
    const nameMatch =
      name.length >= 4 && invName.length >= 4 && (name.includes(invName) || invName.includes(name));
    if (!idMatch && !nameMatch) {
      continue;
    }
    const withItems = inv as PurchaseInvoiceWithItems;
    const item = withItems.items?.[0];
    const articleId = item?.cl_purchase_articles_id;
    if (articleId == null) {
      continue;
    }
    const vatRate = Number(item?.vat_rate_dropdown ?? 0) || 0;
    const gross = inv.gross_price ?? inv.total_amount ?? 0;
    const vatAmount = resolveVatAmount(inv, vatRate, gross);
    return {
      clients_id: inv.clients_id,
      client_name: resolveClientName(inv, counterpartyName),
      purchase_article_id: articleId,
      purchase_accounts_dimensions_id: item?.purchase_accounts_dimensions_id ?? undefined,
      vat_rate: vatRate,
      vat_amount: Math.round(vatAmount * 100) / 100,
      vat_accounts_id: item?.vat_accounts_id ?? undefined,
    };
  }
  return null;
}

function tokenizeDescription(text: string | null | undefined): string[] {
  const cleaned = (text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!cleaned) {
    return [];
  }
  return cleaned.split(/\s+/).filter((t) => t.length >= 2);
}

/**
 * Compute token-overlap (Jaccard + containment) similarity in [0, 1] between
 * a query invoice description and a historical line description.
 */
export function descriptionSimilarity(
  query: string | null | undefined,
  candidate: string | null | undefined,
): number {
  const qTokens = tokenizeDescription(query);
  const cTokens = tokenizeDescription(candidate);
  if (qTokens.length === 0 || cTokens.length === 0) {
    return 0;
  }

  const qSet = new Set(qTokens);
  const cSet = new Set(cTokens);
  let overlap = 0;
  for (const token of qSet) {
    if (cSet.has(token)) {
      overlap += 1;
    }
  }
  if (overlap === 0) {
    return 0;
  }

  const union = qSet.size + cSet.size - overlap;
  const jaccard = overlap / union;
  const containment = overlap / Math.min(qSet.size, cSet.size);
  const score = 0.6 * jaccard + 0.4 * containment;
  return Math.round(score * 10_000) / 10_000;
}

function toTreatment(item: PurchaseInvoiceHistoryItem): BookingLineTreatment {
  return {
    cl_purchase_articles_id: item.cl_purchase_articles_id ?? null,
    purchase_accounts_id: item.purchase_accounts_id ?? null,
    purchase_accounts_dimensions_id: item.purchase_accounts_dimensions_id ?? null,
    vat_rate_dropdown: item.vat_rate_dropdown ?? null,
    vat_accounts_id: item.vat_accounts_id ?? null,
    vat_accounts_dimensions_id: item.vat_accounts_dimensions_id ?? null,
    cl_vat_articles_id: item.cl_vat_articles_id ?? null,
    reversed_vat_id: item.reversed_vat_id ?? null,
  };
}

function treatmentKey(t: BookingLineTreatment): string {
  return [
    t.cl_purchase_articles_id,
    t.purchase_accounts_id,
    t.purchase_accounts_dimensions_id,
    t.vat_rate_dropdown,
    t.vat_accounts_id,
    t.vat_accounts_dimensions_id,
    t.cl_vat_articles_id,
    t.reversed_vat_id,
  ].join("|");
}

interface IndexedHistoryLine {
  invoice: PurchaseInvoiceWithItems;
  item: PurchaseInvoiceHistoryItem;
  treatment: BookingLineTreatment;
  key: string;
  date: string | null;
  similarity: number | null;
}

/**
 * Detailed booking suggestion for a supplier from CONFIRMED purchase-invoice history.
 * Confirmed history outranks any other source; description similarity picks among
 * distinct historical line patterns, with recency breaking ties and acting as fallback.
 */
export function suggestDetailedBookingFromHistory(
  purchases: PurchaseInvoiceWithItems[],
  options: DetailedBookingOptions,
): DetailedBookingSuggestion {
  const confirmed = sortConfirmedDescending(
    purchases.filter((p) => p.clients_id === options.clients_id),
  );
  const queryDescription = options.description?.trim() || null;

  const lines: IndexedHistoryLine[] = [];
  for (const inv of confirmed) {
    const date = invoiceSortKey(inv) || null;
    for (const item of inv.items ?? []) {
      if (item.cl_purchase_articles_id == null && item.purchase_accounts_id == null) {
        continue;
      }
      const treatment = toTreatment(item);
      const lineText = [item.custom_title, inv.notes].filter(Boolean).join(" ");
      const sim = queryDescription ? descriptionSimilarity(queryDescription, lineText) : null;
      lines.push({
        invoice: inv,
        item,
        treatment,
        key: treatmentKey(treatment),
        date,
        similarity: sim,
      });
    }
  }

  const clientName =
    confirmed[0]?.client_name ?? confirmed[0]?.supplier_name ?? options.clientName ?? null;

  if (lines.length === 0) {
    const reverseCharge = detectReverseCharge({
      historyReversedVatId: null,
      hasConfirmedHistory: false,
      text: queryDescription,
      supplierCountryCode: options.supplierCountryCode,
      supplierVatNo: options.supplierVatNo,
      isCompanyVatRegistered: options.isCompanyVatRegistered ?? false,
    });
    return {
      found: false,
      clients_id: options.clients_id,
      client_name: clientName,
      selection_reason: "no_confirmed_history",
      similarity: null,
      suggestion: null,
      reverse_charge: reverseCharge,
      source_invoices: [],
      alternative_patterns: [],
    };
  }

  let winner = lines[0];
  let selectionReason: "description_similarity" | "most_recent_confirmed" = "most_recent_confirmed";

  if (queryDescription) {
    const matching = lines.filter(
      (line): line is IndexedHistoryLine & { similarity: number } =>
        line.similarity !== null && line.similarity >= DESCRIPTION_SIMILARITY_THRESHOLD,
    );
    if (matching.length > 0) {
      const maxSim = Math.max(...matching.map((line) => line.similarity));
      const topBand = matching.filter((line) => maxSim - line.similarity <= DESCRIPTION_TIE_MARGIN);
      topBand.sort((a, b) => {
        const dateCmp = (b.date ?? "").localeCompare(a.date ?? "");
        if (dateCmp !== 0) {
          return dateCmp;
        }
        if (b.invoice.id !== a.invoice.id) {
          return b.invoice.id - a.invoice.id;
        }
        return b.similarity - a.similarity;
      });
      winner = topBand[0];
      selectionReason = "description_similarity";
    }
  }

  const reverseCharge = detectReverseCharge({
    historyReversedVatId: winner.treatment.reversed_vat_id,
    hasConfirmedHistory: true,
    text: queryDescription,
    supplierCountryCode: options.supplierCountryCode,
    supplierVatNo: options.supplierVatNo,
    isCompanyVatRegistered: options.isCompanyVatRegistered ?? false,
  });

  const finalSuggestion: BookingLineTreatment = {
    ...winner.treatment,
    reversed_vat_id: reverseCharge.reversed_vat_id,
  };

  // Deduplicate source invoices contributing to the winning pattern (most recent first).
  const seenSourceIds = new Set<number>();
  const sourceInvoices: SourceInvoiceRef[] = [];
  for (const line of lines) {
    if (line.key !== winner.key || seenSourceIds.has(line.invoice.id)) {
      continue;
    }
    seenSourceIds.add(line.invoice.id);
    sourceInvoices.push({
      id: line.invoice.id,
      number: line.invoice.number ?? line.invoice.invoice_no ?? null,
      date: line.date,
      custom_title: line.item.custom_title ?? null,
      similarity: line.similarity,
    });
  }

  // Collect up to 3 alternative distinct patterns seen for this supplier.
  const altMap = new Map<string, AlternativeBookingPattern>();
  for (const line of lines) {
    if (line.key === winner.key) {
      continue;
    }
    const existing = altMap.get(line.key);
    if (!existing) {
      altMap.set(line.key, {
        treatment: line.treatment,
        sample_title: line.item.custom_title ?? null,
        most_recent_date: line.date,
        invoice_count: 1,
        source_invoice_ids: [line.invoice.id],
      });
    } else if (!existing.source_invoice_ids.includes(line.invoice.id)) {
      existing.invoice_count += 1;
      existing.source_invoice_ids.push(line.invoice.id);
    }
  }

  return {
    found: true,
    clients_id: options.clients_id,
    client_name: clientName,
    selection_reason: selectionReason,
    similarity: selectionReason === "description_similarity" ? winner.similarity : null,
    suggestion: finalSuggestion,
    reverse_charge: reverseCharge,
    source_invoices: sourceInvoices,
    alternative_patterns: [...altMap.values()].slice(0, 3),
  };
}
