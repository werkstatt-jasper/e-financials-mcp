import { describe, expect, it, vi } from "vitest";
import type { EFinancialsClient } from "../client.js";
import { createMockClient, mockTransactionLists } from "../tools/test-helpers.js";
import type { Transaction } from "../types/transaction.js";
import {
  dateRangeOf,
  directionOfRow,
  getDirectionPage,
  labelDirection,
  labelFetchedRows,
  loadIncomingIds,
  loadLabelledTransactions,
  storedDirection,
  toolTypeForDirection,
} from "./stored-direction.js";
import { toolTypeFromRikType } from "./transaction-direction.js";

/** Row as RIK returns it: `rikType` is the stored letter (D incoming, C outgoing). */
function tx(id: number, rikType: unknown, date = "2026-10-01"): Transaction {
  return { id, date, type: rikType, amount: 1 } as Transaction;
}

describe("stored direction", () => {
  it("maps RIK's GET letter to the tool convention", () => {
    expect(toolTypeFromRikType("D")).toBe("C");
    expect(toolTypeFromRikType("C")).toBe("D");
    expect(toolTypeFromRikType(undefined)).toBeUndefined();
    expect(toolTypeFromRikType("X")).toBeUndefined();
    expect(toolTypeFromRikType("d")).toBeUndefined();
  });

  it("asks the type filter for the incoming rows", async () => {
    const client = createMockClient();
    mockTransactionLists(client, [tx(1, "C"), tx(2, "C"), tx(3, "C")], [2]);

    const ids = await loadIncomingIds(client, { start_date: "2026-10-01", status: "PROJECT" });

    expect([...ids]).toEqual([2]);
    expect(client.getAllPages).toHaveBeenCalledWith("/v1/transactions", {
      start_date: "2026-10-01",
      status: "PROJECT",
      type: "D",
    });
  });

  it("labels rows from RIK's returned type without listing the incoming rows", async () => {
    expect(labelDirection([tx(1, "C"), tx(2, "D")], new Set()).map((row) => row.type)).toEqual([
      "D",
      "C",
    ]);

    const client = createMockClient();
    mockTransactionLists(client, [tx(1, "C"), tx(2, "C"), tx(3, "C")], [1, 3]);
    const rows = await loadLabelledTransactions(client, { end_date: "2026-10-31" });
    expect(rows.map((row) => [row.id, row.type])).toEqual([
      [1, "C"],
      [2, "D"],
      [3, "C"],
    ]);
    expect(client.getAllPages).toHaveBeenCalledTimes(1);
    expect(client.getAllPages).toHaveBeenCalledWith("/v1/transactions", {
      end_date: "2026-10-31",
    });
  });

  it("falls back to the incoming rows only for rows without a usable type", async () => {
    const client = createMockClient();
    const rows = [tx(1, undefined), tx(2, "D"), tx(3, "weird")];
    vi.mocked(client.getAllPages).mockImplementation(
      async (_path, params) => (params?.type === "D" ? [{ id: 1 }] : rows) as never,
    );

    const labelled = await loadLabelledTransactions(client, { end_date: "2026-10-31" });
    expect(labelled.map((row) => [row.id, row.type])).toEqual([
      [1, "C"],
      [2, "C"],
      [3, "D"],
    ]);
    expect(client.getAllPages).toHaveBeenCalledWith("/v1/transactions", {
      end_date: "2026-10-31",
      type: "D",
    });
  });

  it("finds the date range of rows", () => {
    expect(dateRangeOf([])).toEqual({});
    expect(dateRangeOf([{ date: null }, {}])).toEqual({});
    expect(
      dateRangeOf([
        { date: "2026-10-05" },
        { date: "2026-09-30T00:00:00" },
        { date: "2026-10-01" },
      ]),
    ).toEqual({ start_date: "2026-09-30", end_date: "2026-10-05" });
  });

  it("labels fetched rows from their type, and from the incoming rows when a type is unusable", async () => {
    const client = createMockClient();
    expect(await labelFetchedRows(client, [], {})).toEqual([]);
    expect(client.getAllPages).not.toHaveBeenCalled();

    const typed = await labelFetchedRows(client, [tx(1, "C"), tx(2, "D")], {});
    expect(typed.map((row) => row.type)).toEqual(["D", "C"]);
    expect(client.getAllPages).not.toHaveBeenCalled();

    vi.mocked(client.getAllPages).mockResolvedValue([{ id: 2 }] as never);
    const rows = await labelFetchedRows(
      client,
      [tx(1, undefined, "2026-10-02"), tx(2, undefined, "2026-10-04")],
      { status: "PROJECT", clients_id: 7 },
    );

    expect(rows.map((row) => row.type)).toEqual(["D", "C"]);
    expect(client.getAllPages).toHaveBeenCalledWith("/v1/transactions", {
      status: "PROJECT",
      clients_id: 7,
      start_date: "2026-10-02",
      end_date: "2026-10-04",
      type: "D",
    });
  });

  it("pages each direction on the server with RIK's type filter", async () => {
    const client = createMockClient();
    vi.mocked(client.get).mockResolvedValueOnce({
      items: [tx(5, "D")],
      current_page: 2,
      total_pages: 3,
    } as never);

    expect(await getDirectionPage(client, { clients_id: 4 }, "C", 2)).toEqual({
      items: [{ ...tx(5, "C"), type: "C" }],
      current_page: 2,
      total_pages: 3,
    });
    expect(client.get).toHaveBeenCalledWith("/v1/transactions", {
      clients_id: 4,
      type: "D",
      page: 2,
    });

    vi.mocked(client.get).mockResolvedValueOnce({
      items: [tx(6, "C")],
      current_page: 1,
      total_pages: 1,
    } as never);
    expect(await getDirectionPage(client, {}, "D")).toEqual({
      items: [{ ...tx(6, "C"), type: "D" }],
      current_page: 1,
      total_pages: 1,
    });
    expect(client.get).toHaveBeenLastCalledWith("/v1/transactions", {
      type: "C",
      page: undefined,
    });
    expect(client.getAllPages).not.toHaveBeenCalled();

    vi.mocked(client.get).mockResolvedValueOnce({} as never);
    expect(await getDirectionPage(client, {}, "C")).toEqual({
      items: [],
      current_page: 1,
      total_pages: 1,
    });
  });

  it("uses the day lists for page rows without a usable type", async () => {
    const client = createMockClient();
    vi.mocked(client.get).mockResolvedValue({
      items: [tx(1, undefined), tx(2, undefined), tx(3, undefined), tx(4, "D")],
    } as never);
    vi.mocked(client.getAllPages).mockImplementation(
      async (_path, params) =>
        (params?.type === "D" ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }]) as never,
    );

    const page = await getDirectionPage(client, { status: "PROJECT" }, "C");
    expect(page.items.map((row) => [row.id, row.type])).toEqual([
      [1, "C"],
      [2, "D"],
      [3, "C"],
      [4, "C"],
    ]);
    expect(client.getAllPages).toHaveBeenCalledWith("/v1/transactions", {
      status: "PROJECT",
      start_date: "2026-10-01",
      end_date: "2026-10-01",
    });
  });

  it("reads one transaction's direction from that day's lists", async () => {
    const client: EFinancialsClient = createMockClient();
    mockTransactionLists(client, [tx(8, "C"), tx(9, "C")], [9]);

    expect(await storedDirection(client, 9, "2026-10-01T00:00:00")).toBe("incoming");
    expect(await storedDirection(client, 8, "2026-10-01")).toBe("outgoing");
    expect(await storedDirection(client, 1, "2026-10-01")).toBe("unknown");
    expect(client.getAllPages).toHaveBeenCalledWith("/v1/transactions", {
      start_date: "2026-10-01",
      end_date: "2026-10-01",
    });
    expect(client.getAllPages).toHaveBeenCalledWith("/v1/transactions", {
      start_date: "2026-10-01",
      end_date: "2026-10-01",
      type: "D",
    });
    expect(toolTypeForDirection("incoming")).toBe("C");
    expect(toolTypeForDirection("outgoing")).toBe("D");
  });

  it("reads a row's direction from its type, falling back to the day lists", async () => {
    const client = createMockClient();
    mockTransactionLists(client, [tx(8, "C"), tx(9, "C")], [9]);

    expect(await directionOfRow(client, { id: 1, type: "D", date: "2026-10-01" })).toBe("incoming");
    expect(await directionOfRow(client, { id: 1, type: "C", date: "2026-10-01" })).toBe("outgoing");
    expect(client.getAllPages).not.toHaveBeenCalled();

    expect(await directionOfRow(client, { id: 9, date: "2026-10-01" })).toBe("incoming");
    expect(await directionOfRow(client, { id: 8, type: "?", date: "2026-10-01" })).toBe("outgoing");
    expect(client.getAllPages).toHaveBeenCalled();
  });

  it("returns unknown for a missing or malformed date without listing", async () => {
    const client = createMockClient();

    expect(await storedDirection(client, 1, undefined)).toBe("unknown");
    expect(await storedDirection(client, 1, null)).toBe("unknown");
    expect(await storedDirection(client, 1, "")).toBe("unknown");
    expect(await storedDirection(client, 1, "not-a-date")).toBe("unknown");
    expect(client.getAllPages).not.toHaveBeenCalled();
  });

  it("returns unknown when the fallback row has no id", async () => {
    const client = createMockClient();
    expect(await directionOfRow(client, { date: "2026-10-01" })).toBe("unknown");
    expect(client.getAllPages).not.toHaveBeenCalled();
  });
});
