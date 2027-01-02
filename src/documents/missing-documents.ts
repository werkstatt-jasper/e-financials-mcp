import type { EFinancialsClient } from "../client.js";
import {
  fetchAllJournalListPages,
  JournalListTruncatedError,
} from "../financial-statements/load-journals.js";
import { roundMoney } from "../money.js";
import type { PurchaseInvoice, SalesInvoice } from "../types/invoice.js";
import type { Journal } from "../types/journal.js";
import type { Transaction } from "../types/transaction.js";
import { DOCUMENT_ENTITY_TYPES, type DocumentEntityType } from "./document-user.js";

export const DEFAULT_MAX_DETAIL_FETCHES = 50;
export const MAX_ALLOWED_DETAIL_FETCHES = 200;
export const DEFAULT_MAX_MISSING_ITEMS = 200;
export const MAX_ALLOWED_MISSING_ITEMS = 1000;
const DETAIL_FETCH_CONCURRENCY = 5;

export interface MissingDocumentEntry {
  entity_type: DocumentEntityType;
  id: number;
  date: string | null;
  number: string | null;
  amount: number;
  currency: string | null;
  counterparty: string | null;
  status: string | null;
}

export interface EntityAuditCounts {
  scanned: number;
  with_document: number;
  missing: number;
  unchecked: number;
}

export interface FindMissingDocumentsOptions {
  start_date: string;
  end_date: string;
  entity_types?: readonly DocumentEntityType[];
  include_drafts?: boolean;
  include_system_journals?: boolean;
  max_detail_fetches?: number;
  max_items?: number;
}

export interface FindMissingDocumentsResult {
  date_range: { start_date: string; end_date: string };
  entity_types: DocumentEntityType[];
  totals: EntityAuditCounts;
  by_entity_type: Partial<Record<DocumentEntityType, EntityAuditCounts>>;
  detail_fetches: number;
  truncated: boolean;
  truncation_reasons: string[];
  missing: MissingDocumentEntry[];
}

function inDateRange(ymd: string | null | undefined, startDate: string, endDate: string): boolean {
  if (!ymd) return false;
  return ymd >= startDate && ymd <= endDate;
}

function hasPositiveId(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Returns true/false when list data carries attachment-ID fields, or undefined
 * when the field is absent and a per-item detail fetch is needed.
 */
export function checkAttachmentFromRecord(
  entityType: DocumentEntityType,
  record: Record<string, unknown>,
): boolean | undefined {
  if (entityType === "purchase_invoice" || entityType === "journal") {
    if (!Object.hasOwn(record, "base_document_files_id")) {
      return undefined;
    }
    return hasPositiveId(record.base_document_files_id);
  }
  if (entityType === "sale_invoice") {
    const hasBaseField = Object.hasOwn(record, "base_document_files_id");
    const hasFilesField = Object.hasOwn(record, "files_id");
    if (!hasBaseField && !hasFilesField) {
      return undefined;
    }
    return hasPositiveId(record.base_document_files_id) || hasPositiveId(record.files_id);
  }
  // transaction
  const hasUploaded = Object.hasOwn(record, "uploaded_files_id");
  const hasTxFile = Object.hasOwn(record, "transactions_files_id");
  if (!hasUploaded && !hasTxFile) {
    return undefined;
  }
  return hasPositiveId(record.uploaded_files_id) || hasPositiveId(record.transactions_files_id);
}

function journalAmount(journal: Journal): number {
  if (!Array.isArray(journal.postings) || journal.postings.length === 0) {
    return 0;
  }
  let debitSum = 0;
  for (const posting of journal.postings) {
    if (posting.is_deleted === true) continue;
    if (posting.type === "D" && typeof posting.amount === "number" && posting.amount > 0) {
      debitSum += posting.amount;
    }
  }
  return roundMoney(debitSum);
}

interface NormalizedCandidate {
  entry: MissingDocumentEntry;
  detailPath: string;
  attached: boolean | undefined;
}

interface EntityCandidateList {
  candidates: NormalizedCandidate[];
  truncatedReason?: string;
}

async function listCandidatesForEntity(
  client: EFinancialsClient,
  entityType: DocumentEntityType,
  startDate: string,
  endDate: string,
  includeDrafts: boolean,
  includeSystemJournals: boolean,
): Promise<EntityCandidateList> {
  if (entityType === "purchase_invoice") {
    const rows = await client.getAllPages<PurchaseInvoice>("/v1/purchase_invoices", {
      start_date: startDate,
      end_date: endDate,
    });
    const out: NormalizedCandidate[] = [];
    for (const inv of rows) {
      if (inv.status === "VOID") continue;
      if (!includeDrafts && inv.status === "PROJECT") continue;
      const date = inv.journal_date ?? inv.create_date ?? inv.invoice_date ?? null;
      if (!inDateRange(date, startDate, endDate)) continue;
      out.push({
        entry: {
          entity_type: "purchase_invoice",
          id: inv.id,
          date,
          number: inv.number ?? inv.invoice_no ?? null,
          amount: roundMoney(inv.gross_price ?? inv.total_amount ?? 0),
          currency: inv.cl_currencies_id,
          counterparty: inv.client_name ?? inv.supplier_name ?? null,
          status: inv.status,
        },
        detailPath: `/v1/purchase_invoices/${inv.id}`,
        attached: checkAttachmentFromRecord(
          "purchase_invoice",
          inv as unknown as Record<string, unknown>,
        ),
      });
    }
    return { candidates: out };
  }

  if (entityType === "sale_invoice") {
    const rows = await client.getAllPages<SalesInvoice>("/v1/sale_invoices", {
      start_date: startDate,
      end_date: endDate,
    });
    const out: NormalizedCandidate[] = [];
    for (const inv of rows) {
      if (inv.status === "VOID") continue;
      if (!includeDrafts && inv.status === "PROJECT") continue;
      const date = inv.journal_date ?? inv.create_date ?? inv.invoice_date ?? null;
      if (!inDateRange(date, startDate, endDate)) continue;
      out.push({
        entry: {
          entity_type: "sale_invoice",
          id: inv.id,
          date,
          number: inv.number ?? inv.invoice_no ?? null,
          amount: roundMoney(inv.gross_price ?? inv.total_amount ?? 0),
          currency: inv.cl_currencies_id,
          counterparty: inv.client_name,
          status: inv.status,
        },
        detailPath: `/v1/sale_invoices/${inv.id}`,
        attached: checkAttachmentFromRecord(
          "sale_invoice",
          inv as unknown as Record<string, unknown>,
        ),
      });
    }
    return { candidates: out };
  }

  if (entityType === "journal") {
    let rows: Journal[];
    try {
      rows = await fetchAllJournalListPages(client, {
        start_date: startDate,
        end_date: endDate,
        ...(includeSystemJournals ? {} : { operation_type: "ENTRY" }),
      });
    } catch (err) {
      if (err instanceof JournalListTruncatedError) {
        return { candidates: [], truncatedReason: "journal_page_limit" };
      }
      throw err;
    }
    const out: NormalizedCandidate[] = [];
    for (const j of rows) {
      if (j.is_deleted === true || j.id == null) continue;
      if (!includeSystemJournals && j.operation_type != null && j.operation_type !== "ENTRY") {
        continue;
      }
      const status = j.registered === true ? "CONFIRMED" : "PROJECT";
      if (!includeDrafts && status === "PROJECT") continue;
      const date = j.effective_date;
      if (!inDateRange(date, startDate, endDate)) continue;
      out.push({
        entry: {
          entity_type: "journal",
          id: j.id,
          date,
          number: j.document_number ?? (j.number != null ? String(j.number) : null),
          amount: journalAmount(j),
          currency: j.cl_currencies_id ?? null,
          counterparty: j.title ?? null,
          status,
        },
        detailPath: `/v1/journals/${j.id}`,
        attached: checkAttachmentFromRecord("journal", j as unknown as Record<string, unknown>),
      });
    }
    return { candidates: out };
  }

  // transaction
  const rows = await client.getAllPages<Transaction>("/v1/transactions", {
    start_date: startDate,
    end_date: endDate,
  });
  const out: NormalizedCandidate[] = [];
  for (const tx of rows) {
    if (tx.is_deleted === true || tx.status === "VOID") continue;
    if (!includeDrafts && tx.status === "PROJECT") continue;
    const date = tx.date;
    if (!inDateRange(date, startDate, endDate)) continue;
    out.push({
      entry: {
        entity_type: "transaction",
        id: tx.id,
        date,
        number: tx.ref_number ?? null,
        amount: roundMoney(tx.amount),
        currency: tx.cl_currencies_id,
        counterparty: tx.bank_account_name ?? tx.description ?? null,
        status: tx.status,
      },
      detailPath: `/v1/transactions/${tx.id}`,
      attached: checkAttachmentFromRecord("transaction", tx as unknown as Record<string, unknown>),
    });
  }
  return { candidates: out };
}

async function fetchDetailStatuses(
  client: EFinancialsClient,
  tasks: Array<{ entityType: DocumentEntityType; candidate: NormalizedCandidate }>,
): Promise<Map<NormalizedCandidate, boolean | "error">> {
  const outcomes = new Map<NormalizedCandidate, boolean | "error">();
  let next = 0;

  async function worker(): Promise<void> {
    while (next < tasks.length) {
      const task = tasks[next++];
      try {
        const detail = await client.get<Record<string, unknown>>(task.candidate.detailPath);
        const detailAttached = checkAttachmentFromRecord(
          task.entityType,
          detail as unknown as Record<string, unknown>,
        );
        outcomes.set(task.candidate, detailAttached ?? false);
      } catch {
        outcomes.set(task.candidate, "error");
      }
    }
  }

  const workers = Array.from({ length: Math.min(DETAIL_FETCH_CONCURRENCY, tasks.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return outcomes;
}

export async function findMissingDocuments(
  client: EFinancialsClient,
  options: FindMissingDocumentsOptions,
): Promise<FindMissingDocumentsResult> {
  const entityTypes: DocumentEntityType[] = options.entity_types
    ? [...new Set(options.entity_types)]
    : [...DOCUMENT_ENTITY_TYPES];
  const includeDrafts = options.include_drafts ?? true;
  const includeSystemJournals = options.include_system_journals ?? false;
  const maxDetailFetches = Math.min(
    options.max_detail_fetches ?? DEFAULT_MAX_DETAIL_FETCHES,
    MAX_ALLOWED_DETAIL_FETCHES,
  );
  const maxItems = Math.min(
    options.max_items ?? DEFAULT_MAX_MISSING_ITEMS,
    MAX_ALLOWED_MISSING_ITEMS,
  );

  const listsByEntity = await Promise.all(
    entityTypes.map((entityType) =>
      listCandidatesForEntity(
        client,
        entityType,
        options.start_date,
        options.end_date,
        includeDrafts,
        includeSystemJournals,
      ),
    ),
  );

  const truncationReasons = new Set<string>();
  const detailTasks: Array<{ entityType: DocumentEntityType; candidate: NormalizedCandidate }> = [];

  for (let i = 0; i < entityTypes.length; i++) {
    const entityType = entityTypes[i];
    const list = listsByEntity[i];
    if (list.truncatedReason) {
      truncationReasons.add(list.truncatedReason);
    }
    for (const candidate of list.candidates) {
      if (candidate.attached === undefined && detailTasks.length < maxDetailFetches) {
        detailTasks.push({ entityType, candidate });
      }
    }
  }

  const detailOutcomes = await fetchDetailStatuses(client, detailTasks);
  const detailFetches = detailTasks.length;

  const totals: EntityAuditCounts = {
    scanned: 0,
    with_document: 0,
    missing: 0,
    unchecked: 0,
  };
  const byEntityType: Partial<Record<DocumentEntityType, EntityAuditCounts>> = {};
  const allMissing: MissingDocumentEntry[] = [];

  for (let i = 0; i < entityTypes.length; i++) {
    const entityType = entityTypes[i];
    const candidates = listsByEntity[i].candidates;
    const counts: EntityAuditCounts = {
      scanned: candidates.length,
      with_document: 0,
      missing: 0,
      unchecked: 0,
    };

    for (const candidate of candidates) {
      let attached = candidate.attached;
      if (attached === undefined) {
        const outcome = detailOutcomes.get(candidate);
        if (outcome === undefined) {
          counts.unchecked += 1;
          truncationReasons.add("detail_fetch_limit");
          continue;
        }
        if (outcome === "error") {
          counts.unchecked += 1;
          truncationReasons.add("detail_fetch_error");
          continue;
        }
        attached = outcome;
      }

      if (attached) {
        counts.with_document += 1;
      } else {
        counts.missing += 1;
        allMissing.push(candidate.entry);
      }
    }

    byEntityType[entityType] = counts;
    totals.scanned += counts.scanned;
    totals.with_document += counts.with_document;
    totals.missing += counts.missing;
    totals.unchecked += counts.unchecked;
  }

  let missing = allMissing;
  if (allMissing.length > maxItems) {
    missing = allMissing.slice(0, maxItems);
    truncationReasons.add("max_items_limit");
  }

  const reasons = [...truncationReasons];
  return {
    date_range: { start_date: options.start_date, end_date: options.end_date },
    entity_types: entityTypes,
    totals,
    by_entity_type: byEntityType,
    detail_fetches: detailFetches,
    truncated: reasons.length > 0,
    truncation_reasons: reasons,
    missing,
  };
}
