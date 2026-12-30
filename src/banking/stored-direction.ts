import type { EFinancialsClient } from "../client.js";
import type { Transaction } from "../types/transaction.js";
import {
  directionFromToolType,
  rikTypeForToolType,
  type ToolTransactionType,
  type TransactionDirection,
  toolTypeFromRikType,
} from "./transaction-direction.js";

/** Incoming or outgoing only with positive evidence; unknown when the row cannot be placed. */
export type StoredDirection = TransactionDirection | "unknown";

/**
 * Since 17.12.2026, RIK's GET returns the stored letter: `D` for an incoming
 * payment and `C` for an outgoing one. The `type` list filter uses the same
 * letters, so `D` selects the incoming rows. The day-list lookup is kept only
 * as a fallback for rows whose `type` is missing or not `C` / `D`.
 */
const INCOMING_FILTER = "D";

export interface TransactionListFilter {
  start_date?: string;
  end_date?: string;
  status?: string;
  clients_id?: number;
  modified_since?: string;
}

/** Ids of the transactions RIK stored as incoming, within the filter. */
export async function loadIncomingIds(
  client: EFinancialsClient,
  filter: TransactionListFilter,
): Promise<Set<number>> {
  const rows = await client.getAllPages<Transaction>("/v1/transactions", {
    ...filter,
    type: INCOMING_FILTER,
  });
  return new Set(rows.map((row) => row.id));
}

/**
 * Sets the tool type on each row: from RIK's returned `type` when it is `C` or
 * `D`, otherwise from the incoming-id set (day-list fallback: incoming rows
 * become C, the rest D).
 */
export function labelDirection<T extends { id: number; type?: unknown }>(
  rows: readonly T[],
  incomingIds: ReadonlySet<number>,
): Array<T & { type: ToolTransactionType }> {
  return rows.map((row) => {
    const fromType = toolTypeFromRikType(row.type);
    if (fromType !== undefined) {
      return { ...row, type: fromType };
    }
    return { ...row, type: incomingIds.has(row.id) ? "C" : "D" };
  });
}

function needsDayListFallback(rows: ReadonlyArray<{ type?: unknown }>): boolean {
  return rows.some((row) => toolTypeFromRikType(row.type) === undefined);
}

/** All transactions within the filter, labelled with their stored direction. */
export async function loadLabelledTransactions(
  client: EFinancialsClient,
  filter: TransactionListFilter,
): Promise<Transaction[]> {
  const rows = await client.getAllPages<Transaction>("/v1/transactions", { ...filter });
  const incomingIds = needsDayListFallback(rows)
    ? await loadIncomingIds(client, filter)
    : new Set<number>();
  return labelDirection(rows, incomingIds);
}

/** Earliest and latest `date` of the rows, as a list filter. */
export function dateRangeOf(rows: ReadonlyArray<{ date?: string | null }>): {
  start_date?: string;
  end_date?: string;
} {
  const dates = rows
    .map((row) => String(row.date ?? "").slice(0, 10))
    .filter((date) => date !== "")
    .sort();
  if (dates.length === 0) {
    return {};
  }
  return { start_date: dates[0], end_date: dates[dates.length - 1] };
}

/** Labels rows that were already fetched; the day lists are read only when a row's type is unusable. */
export async function labelFetchedRows(
  client: EFinancialsClient,
  rows: readonly Transaction[],
  filter: Pick<TransactionListFilter, "status" | "clients_id">,
): Promise<Transaction[]> {
  if (rows.length === 0) {
    return [];
  }
  const incomingIds = needsDayListFallback(rows)
    ? await loadIncomingIds(client, {
        status: filter.status,
        clients_id: filter.clients_id,
        ...dateRangeOf(rows),
      })
    : new Set<number>();
  return labelDirection(rows, incomingIds);
}

export interface TransactionPage {
  items: Transaction[];
  current_page: number;
  total_pages: number;
}

/**
 * One RIK page of the rows stored in the given tool direction, filtered
 * server-side with RIK's `type` parameter (tool C -> RIK D, tool D -> RIK C)
 * and labelled with the tool direction.
 */
export async function getDirectionPage(
  client: EFinancialsClient,
  filter: TransactionListFilter,
  toolType: ToolTransactionType,
  page?: number,
): Promise<TransactionPage> {
  const response = await client.get<Transaction>("/v1/transactions", {
    ...filter,
    type: rikTypeForToolType(toolType),
    page,
  });
  const items = response.items || [];
  let labelled: Transaction[];
  if (!needsDayListFallback(items)) {
    labelled = labelDirection(items, new Set());
  } else {
    // Day-list fallback for rows without a usable type. A row the day lists
    // cannot place takes the direction RIK's filter selected it for.
    const incomingIds = await loadIncomingIds(client, { ...filter, ...dateRangeOf(items) });
    const unfiltered = await client.getAllPages<Transaction>("/v1/transactions", {
      ...filter,
      ...dateRangeOf(items),
    });
    const listed = new Set(unfiltered.map((row) => row.id));
    labelled = items.map((row) => {
      const fromType = toolTypeFromRikType(row.type);
      if (fromType !== undefined) {
        return { ...row, type: fromType };
      }
      if (incomingIds.has(row.id)) {
        return { ...row, type: "C" as const };
      }
      return { ...row, type: listed.has(row.id) ? ("D" as const) : toolType };
    });
  }
  return {
    items: labelled,
    current_page: response.current_page || 1,
    total_pages: response.total_pages || 1,
  };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Stored direction of one transaction on that day (day-list fallback).
 * Incoming when the row is in the incoming filter, outgoing when it is only in
 * the unfiltered list, and unknown when it is in neither or the date is unusable.
 * A missing row is not treated as outgoing.
 */
export async function storedDirection(
  client: EFinancialsClient,
  id: number,
  date: unknown,
): Promise<StoredDirection> {
  const day = typeof date === "string" ? date.slice(0, 10) : "";
  if (!DAY.test(day)) {
    return "unknown";
  }
  const filter = { start_date: day, end_date: day };
  const [rows, incomingIds] = await Promise.all([
    client.getAllPages<Transaction>("/v1/transactions", filter),
    loadIncomingIds(client, filter),
  ]);
  if (incomingIds.has(id)) {
    return "incoming";
  }
  return rows.some((row) => row.id === id) ? "outgoing" : "unknown";
}

/**
 * Stored direction of one transaction row that was read with GET.
 * Uses RIK's returned `type` when it is `C` or `D`; otherwise falls back to
 * that day's lists.
 */
export async function directionOfRow(
  client: EFinancialsClient,
  row: { id?: number; type?: unknown; date?: unknown },
  fallbackDate?: unknown,
  id: number | undefined = row.id,
): Promise<StoredDirection> {
  const fromType = toolTypeFromRikType(row.type);
  if (fromType !== undefined) {
    return directionFromToolType(fromType);
  }
  return id === undefined ? "unknown" : storedDirection(client, id, row.date ?? fallbackDate);
}

export function toolTypeForDirection(direction: TransactionDirection): ToolTransactionType {
  return direction === "incoming" ? "C" : "D";
}
