import { z } from "zod";
import type { EFinancialsClient } from "../client.js";
import {
  attachEntityDocument,
  DOCUMENT_ENTITY_TYPES,
  deleteEntityDocument,
  getEntityDocument,
} from "../documents/document-user.js";
import {
  DEFAULT_AMOUNT_TOLERANCE,
  DEFAULT_DATE_WINDOW_DAYS,
  detectDuplicatePurchaseInvoice,
  MAX_DATE_WINDOW_DAYS,
  NUMBER_MATCH_WINDOW_DAYS,
} from "../documents/duplicate-purchase-invoice.js";
import {
  DEFAULT_MAX_DETAIL_FETCHES,
  DEFAULT_MAX_MISSING_ITEMS,
  findMissingDocuments,
  MAX_ALLOWED_DETAIL_FETCHES,
  MAX_ALLOWED_MISSING_ITEMS,
} from "../documents/missing-documents.js";
import type { ToolRecord } from "../server-setup.js";
import {
  optionalBoolean,
  optionalNonNegativeInt,
  optionalNumber,
  optionalPositiveInt,
  optionalString,
  parseToolArgs,
  positiveInt,
  ymdDateString,
} from "../validation/tool-args.js";

const entityTypeEnum = z.enum(DOCUMENT_ENTITY_TYPES);

const entityRefSchema = z.object({
  entity_type: entityTypeEnum,
  id: positiveInt,
});

const attachDocumentSchema = z.object({
  entity_type: entityTypeEnum,
  id: positiveInt,
  file_path: z.string().min(1),
  filename: optionalString,
});

const findMissingDocumentsSchema = z
  .object({
    start_date: ymdDateString,
    end_date: ymdDateString,
    entity_types: z.array(entityTypeEnum).min(1).optional(),
    include_drafts: optionalBoolean,
    include_system_journals: optionalBoolean,
    max_detail_fetches: optionalNonNegativeInt.refine(
      (v) => v === undefined || v <= MAX_ALLOWED_DETAIL_FETCHES,
      `Must be at most ${MAX_ALLOWED_DETAIL_FETCHES}`,
    ),
    max_items: optionalPositiveInt.refine(
      (v) => v === undefined || v <= MAX_ALLOWED_MISSING_ITEMS,
      `Must be at most ${MAX_ALLOWED_MISSING_ITEMS}`,
    ),
  })
  .refine((data) => data.start_date <= data.end_date, {
    message: "start_date must be on or before end_date",
    path: ["end_date"],
  });

const detectDuplicatePurchaseInvoiceSchema = z
  .object({
    clients_id: optionalPositiveInt,
    supplier_name: optionalString,
    supplier_reg_code: optionalString,
    invoice_number: z.string().trim().min(1),
    gross_amount: z.coerce.number().finite(),
    invoice_date: ymdDateString,
    currency: optionalString,
    amount_tolerance: optionalNumber.refine(
      (v) => v === undefined || (Number.isFinite(v) && v >= 0),
      "Must be a non-negative number",
    ),
    date_window_days: optionalNonNegativeInt.refine(
      (v) => v === undefined || v <= MAX_DATE_WINDOW_DAYS,
      `Must be at most ${MAX_DATE_WINDOW_DAYS}`,
    ),
  })
  .refine(
    (data) =>
      data.clients_id !== undefined ||
      (data.supplier_name !== undefined && data.supplier_name.trim().length > 0) ||
      (data.supplier_reg_code !== undefined && data.supplier_reg_code.trim().length > 0),
    {
      message: "Provide at least one of clients_id, supplier_name, or supplier_reg_code",
      path: ["clients_id"],
    },
  );

function jsonText(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  };
}

export function createDocumentTools(client: EFinancialsClient): ToolRecord {
  return {
    attach_document: {
      description:
        "Attach (upload) a source document to a purchase invoice, sales invoice, journal entry, or bank transaction (PUT .../document_user). Accepts a local file path, https:// URL, or inline base64:<data> / base64:<ext>:<data> (max 10 MiB). Existing per-entity upload_* tools remain available and continue to work unchanged.",
      inputSchema: {
        type: "object" as const,
        properties: {
          entity_type: {
            type: "string",
            enum: [...DOCUMENT_ENTITY_TYPES],
            description:
              "Target entity type: purchase_invoice, sale_invoice, journal, or transaction",
          },
          id: {
            type: "number",
            description: "ID of the target entity",
          },
          file_path: {
            type: "string",
            description:
              "Local path, https:// URL (server fetches bytes), or inline base64:<data> / base64:<ext>:<data>. If MCP_FILE_UPLOAD_ROOT is set, path inputs must be relative to that directory. Max 10 MiB.",
          },
          filename: {
            type: "string",
            description:
              "Optional archive filename override (e.g. Invoice-6390.pdf). Wins over Content-Disposition and path/URL basename.",
          },
        },
        required: ["entity_type", "id", "file_path"],
      },
      handler: async (params: unknown) => {
        const args = parseToolArgs(attachDocumentSchema, params);
        const result = await attachEntityDocument(
          client,
          args.entity_type,
          args.id,
          args.file_path,
          {
            filename: args.filename,
          },
        );
        return jsonText({
          success: true,
          entity_type: args.entity_type,
          id: args.id,
          filename: result.filename,
          message: result.message,
          response: result.response,
        });
      },
    },

    get_document: {
      description:
        "Get the user-uploaded source document attached to a purchase invoice, sales invoice, journal entry, or bank transaction (GET .../document_user, OpenAPI ApiFile: name + base64 contents). Read-only. Existing per-entity get_*_file tools remain available and continue to work unchanged.",
      inputSchema: {
        type: "object" as const,
        properties: {
          entity_type: {
            type: "string",
            enum: [...DOCUMENT_ENTITY_TYPES],
            description:
              "Target entity type: purchase_invoice, sale_invoice, journal, or transaction",
          },
          id: {
            type: "number",
            description: "ID of the target entity",
          },
        },
        required: ["entity_type", "id"],
      },
      handler: async (params: unknown) => {
        const args = parseToolArgs(entityRefSchema, params);
        const response = await getEntityDocument(client, args.entity_type, args.id);
        return jsonText(response);
      },
    },

    delete_document: {
      description:
        "Delete the user-uploaded source document from a purchase invoice, sales invoice, journal entry, or bank transaction (DELETE .../document_user). Existing per-entity delete_*_file tools remain available and continue to work unchanged.",
      inputSchema: {
        type: "object" as const,
        properties: {
          entity_type: {
            type: "string",
            enum: [...DOCUMENT_ENTITY_TYPES],
            description:
              "Target entity type: purchase_invoice, sale_invoice, journal, or transaction",
          },
          id: {
            type: "number",
            description: "ID of the target entity",
          },
        },
        required: ["entity_type", "id"],
      },
      handler: async (params: unknown) => {
        const args = parseToolArgs(entityRefSchema, params);
        const response = await deleteEntityDocument(client, args.entity_type, args.id);
        return jsonText(response);
      },
    },

    find_missing_documents: {
      description:
        "Audit accounting entries in a date range for missing source documents (Estonian RPS requires a source document for every accounting entry). Scans purchase invoices, sales invoices, manual journal entries (operation_type=ENTRY by default to avoid double-counting auto-generated invoice/transaction journals), and bank transactions (or a filtered subset), using list file-ID fields directly and falling back to bounded per-item GETs only when list rows omit them. Returns counts, missing entry details, and truncation flags. Read-only.",
      inputSchema: {
        type: "object" as const,
        properties: {
          start_date: {
            type: "string",
            description: "Start of audit period (YYYY-MM-DD, inclusive)",
          },
          end_date: {
            type: "string",
            description: "End of audit period (YYYY-MM-DD, inclusive)",
          },
          entity_types: {
            type: "array",
            items: {
              type: "string",
              enum: [...DOCUMENT_ENTITY_TYPES],
            },
            description:
              "Optional subset of entity types to scan. Defaults to all four: purchase_invoice, sale_invoice, journal, transaction.",
          },
          include_drafts: {
            type: "boolean",
            description:
              "Include draft (PROJECT / unregistered) entries in addition to confirmed entries. Default: true. Voided and deleted entries are always skipped.",
          },
          include_system_journals: {
            type: "boolean",
            description:
              "Also scan auto-generated system journals (PURCHASE_INVOICE, SALE_INVOICE, TRANSACTION, etc.). Default: false (scans manual ENTRY journals only).",
          },
          max_detail_fetches: {
            type: "number",
            description: `Max per-item detail GETs when list items omit file-reference fields (default ${DEFAULT_MAX_DETAIL_FETCHES}, 0 to skip detail GETs, max ${MAX_ALLOWED_DETAIL_FETCHES}).`,
          },
          max_items: {
            type: "number",
            description: `Max missing entries returned in the missing[] array (default ${DEFAULT_MAX_MISSING_ITEMS}, max ${MAX_ALLOWED_MISSING_ITEMS}). Totals still reflect all scanned entries.`,
          },
        },
        required: ["start_date", "end_date"],
      },
      handler: async (params: unknown) => {
        const args = parseToolArgs(findMissingDocumentsSchema, params);
        const result = await findMissingDocuments(client, args);
        return jsonText(result);
      },
    },

    detect_duplicate_purchase_invoice: {
      description: `Check for potential duplicate purchase invoices before creating a new one, matching by supplier (clients_id, supplier_name, or supplier_reg_code), normalised invoice number (case/whitespace/separator-insensitive, checked across at least ±${NUMBER_MATCH_WINDOW_DAYS} days), gross amount (with tolerance and optional currency check), and invoice date (within a day window). Returns ranked match candidates with level (exact, likely, possible) and reasons. Read-only.`,
      inputSchema: {
        type: "object" as const,
        properties: {
          clients_id: {
            type: "number",
            description:
              "Supplier client ID (recommended when known). At least one of clients_id, supplier_name, or supplier_reg_code is required.",
          },
          supplier_name: {
            type: "string",
            description:
              "Supplier name (used for normalised name matching when clients_id is not known).",
          },
          supplier_reg_code: {
            type: "string",
            description:
              "Supplier registry code (resolved via /v1/clients when clients_id is not provided).",
          },
          invoice_number: {
            type: "string",
            description:
              "Invoice number to check (normalised for case, spaces, and separators like -, /, _, .).",
          },
          gross_amount: {
            type: "number",
            description: "Invoice gross amount.",
          },
          invoice_date: {
            type: "string",
            description: "Invoice date (YYYY-MM-DD).",
          },
          currency: {
            type: "string",
            description:
              "Optional 3-letter currency code (e.g. EUR, USD); prevents amount-only matches across different currencies.",
          },
          amount_tolerance: {
            type: "number",
            description: `Max gross amount difference for a near-amount match (default ${DEFAULT_AMOUNT_TOLERANCE}; exact amount is <= 0.01).`,
          },
          date_window_days: {
            type: "number",
            description: `Plus/minus days around invoice_date for date/amount proximity matches (default ${DEFAULT_DATE_WINDOW_DAYS}, max ${MAX_DATE_WINDOW_DAYS}). Same-supplier invoice-number matches are still checked across ±${NUMBER_MATCH_WINDOW_DAYS} days.`,
          },
        },
        required: ["invoice_number", "gross_amount", "invoice_date"],
      },
      handler: async (params: unknown) => {
        const args = parseToolArgs(detectDuplicatePurchaseInvoiceSchema, params);
        const result = await detectDuplicatePurchaseInvoice(client, args);
        return jsonText(result);
      },
    },
  };
}
