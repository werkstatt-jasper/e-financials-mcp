export interface Transaction {
  id: number;
  accounts_id: number;
  accounts_dimensions_id: number;
  clients_id: number | null;
  bank_accounts_id: number;
  bank_ref_number: string;
  bank_subtype: string;
  /**
   * As returned by tools: C = money in, D = money out. RIK's GET letter is the
   * opposite (D incoming, C outgoing); the tools translate it. Typed as the
   * documented enum, but callers must tolerate unexpected runtime values.
   */
  type: "C" | "D";
  bank_account_no: string | null;
  bank_account_name: string | null;
  ref_number: string | null;
  amount: number;
  cl_currencies_id: string;
  description: string;
  date: string;
  status: "PROJECT" | "CONFIRMED" | "VOID";
  is_deleted: boolean;
  currency_rate: number;
  base_amount: number;
  transactions_files_id?: number | null;
  uploaded_files_id?: number | null;
}

export interface ListTransactionsParams {
  status?: "PROJECT" | "CONFIRMED" | "VOID";
  modified_since?: string;
  start_date?: string;
  end_date?: string;
  bank_accounts_id?: number;
  type?: "C" | "D";
  clients_id?: number;
  page?: number;
}

export interface UpdateTransactionParams {
  clients_id?: number;
  accounts_id?: number;
  description?: string;
  /** Tool contract: C = money in, D = money out. */
  type?: "C" | "D";
}

/** OpenAPI `TransactionsDistribution` — one row in the register payload (`TransactionsDistributions`). */
export interface TransactionDistributionRow {
  related_table: string;
  amount: number;
  related_id?: number;
  related_sub_id?: number;
}

/** Writable fields for POST `/v1/transactions` (OpenAPI `Transactions`; read-only fields omitted). */
export interface CreateTransactionParams {
  accounts_dimensions_id: number;
  type: "C" | "D";
  amount: number;
  cl_currencies_id: string;
  date: string;
  clients_id?: number;
  description?: string;
  ref_number?: string;
  bank_account_name?: string;
  base_amount?: number;
  currency_rate?: number;
  transactions_files_id?: number;
  export_format?: string;
}
