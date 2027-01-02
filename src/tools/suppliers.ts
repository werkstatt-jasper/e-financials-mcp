import { z } from "zod";
import { EFinancialsApiError } from "../api-error.js";
import {
  type PurchaseInvoiceWithItems,
  suggestDetailedBookingFromHistory,
} from "../banking/supplier-history.js";
import type { EFinancialsClient } from "../client.js";
import { isCompanyVatRegistered } from "../invoices/purchase-vat-defaults.js";
import {
  type ClientRecord,
  DEFAULT_FUZZY_NAME_THRESHOLD,
  extractOwnCompanyIdentity,
  isOwnCompanyName,
  normalizeCode,
  normalizeIban,
  normalizeVatNo,
  type OwnCompanyIdentity,
  readClientCountryCode,
  readClientRegCode,
  readClientVatNo,
  resolveSupplierMatch,
  stripLegalForms,
} from "../suppliers/resolution.js";
import type { BankAccounts, VatInfo } from "../types/accounts.js";
import type { Client } from "../types/clients.js";
import {
  optionalBoolean,
  optionalNumber,
  optionalPositiveInt,
  optionalString,
  parseToolArgs,
  positiveInt,
} from "../validation/tool-args.js";
import { buildCreateClientApiParams } from "./clients.js";

const DEFAULT_HISTORY_INVOICES = 10;
const MAX_HISTORY_INVOICES = 25;
const HYDRATE_CONCURRENCY = 5;

const resolveSupplierSchema = z
  .object({
    reg_code: optionalString,
    vat_no: optionalString,
    iban: optionalString,
    name: optionalString,
    name_threshold: optionalNumber.refine(
      (v) => v === undefined || (v > 0 && v <= 1),
      "name_threshold must be between 0 (exclusive) and 1",
    ),
    auto_create: optionalBoolean,
    country_code: optionalString,
    email: optionalString,
    phone: optionalString,
    address: optionalString,
    city: optionalString,
    postal_code: optionalString,
    payment_term_days: optionalPositiveInt,
    is_physical_entity: optionalBoolean,
  })
  .refine(
    (v) => Boolean(v.reg_code?.trim() || v.vat_no?.trim() || v.iban?.trim() || v.name?.trim()),
    "Provide at least one of reg_code, vat_no, iban, or name",
  );

const findClientByCodeSchema = z.object({
  code: z.string().trim().min(1),
  is_supplier: optionalBoolean,
  is_buyer: optionalBoolean,
});

const suggestBookingSchema = z.object({
  clients_id: positiveInt,
  description: optionalString,
  max_invoices: optionalPositiveInt.refine(
    (v) => v === undefined || v <= MAX_HISTORY_INVOICES,
    `max_invoices must be at most ${MAX_HISTORY_INVOICES}`,
  ),
});

async function loadOwnCompanyIdentity(client: EFinancialsClient): Promise<OwnCompanyIdentity> {
  const [vatResult, bankResult, invoiceInfoResult] = await Promise.allSettled([
    client.get<VatInfo>("/v1/vat_info"),
    client.get<BankAccounts>("/v1/bank_accounts"),
    client.get<{ invoice_company_name?: string | null; company_name?: string | null }>(
      "/v1/invoice_info",
    ),
  ]);

  const vatInfo =
    vatResult.status === "fulfilled"
      ? (vatResult.value as unknown as Partial<VatInfo> & {
          reg_code?: string | null;
          code?: string | null;
        })
      : null;

  let bankAccounts: BankAccounts[] = [];
  if (bankResult.status === "fulfilled") {
    const raw = bankResult.value as unknown;
    if (Array.isArray(raw)) {
      bankAccounts = raw as BankAccounts[];
    } else if (
      raw &&
      typeof raw === "object" &&
      Array.isArray((raw as { items?: unknown }).items)
    ) {
      bankAccounts = (raw as { items: BankAccounts[] }).items;
    }
  }

  const invoiceInfo =
    invoiceInfoResult.status === "fulfilled"
      ? (invoiceInfoResult.value as unknown as {
          invoice_company_name?: string | null;
          company_name?: string | null;
        })
      : null;

  return extractOwnCompanyIdentity(vatInfo, bankAccounts, invoiceInfo);
}

function invoiceDateKey(inv: PurchaseInvoiceWithItems): string {
  return inv.create_date ?? inv.invoice_date ?? "";
}

async function hydratePurchaseInvoiceItems(
  client: EFinancialsClient,
  invoices: PurchaseInvoiceWithItems[],
): Promise<PurchaseInvoiceWithItems[]> {
  const results: PurchaseInvoiceWithItems[] = new Array(invoices.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (next < invoices.length) {
      const idx = next++;
      const inv = invoices[idx];
      if (Array.isArray(inv.items) && inv.items.length > 0) {
        results[idx] = inv;
        continue;
      }
      try {
        const detail = (await client.get<PurchaseInvoiceWithItems>(
          `/v1/purchase_invoices/${inv.id}`,
        )) as unknown as PurchaseInvoiceWithItems;
        results[idx] = {
          ...inv,
          ...detail,
          id: inv.id,
          clients_id: detail.clients_id ?? inv.clients_id,
          status: detail.status ?? inv.status,
        };
      } catch {
        results[idx] = inv;
      }
    }
  }

  const workers = Array.from({ length: Math.min(HYDRATE_CONCURRENCY, invoices.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return results;
}

export function createSupplierTools(client: EFinancialsClient) {
  return {
    resolve_supplier: {
      description:
        "Resolve a supplier against existing clients using strict match precedence: " +
        "Estonian registry code (reg_code) > VAT number (vat_no) > IBAN (iban) > fuzzy name " +
        "(legal-form suffixes like OÜ/AS/GmbH stripped). Excludes your own company using VAT and bank account data. " +
        "Returns status (matched, ambiguous, not_found, or created), match method, confidence score, and candidates when ambiguous. " +
        "Read-only unless auto_create=true (which creates a new supplier when nothing matches and name is provided; never auto-creates on ambiguity).",
      inputSchema: {
        type: "object" as const,
        properties: {
          reg_code: {
            type: "string",
            description: "Supplier registry code or personal ID (highest match precedence)",
          },
          vat_no: {
            type: "string",
            description: "Supplier VAT number, e.g. EE100123456 (second precedence)",
          },
          iban: {
            type: "string",
            description: "Supplier bank account IBAN (third precedence)",
          },
          name: {
            type: "string",
            description:
              "Supplier name for fuzzy matching (lowest precedence; required when auto_create=true)",
          },
          name_threshold: {
            type: "number",
            description: `Minimum fuzzy name similarity in (0, 1] (default: ${DEFAULT_FUZZY_NAME_THRESHOLD})`,
          },
          auto_create: {
            type: "boolean",
            description:
              "When true and no existing client matches (not ambiguous), create the supplier using the create_client mapping. Requires name. Write operation; default false.",
          },
          country_code: {
            type: "string",
            description: "Optional country code (e.g. EE, DE, US) used when auto_create=true",
          },
          email: {
            type: "string",
            description: "Optional email address used when auto_create=true",
          },
          phone: {
            type: "string",
            description: "Optional phone number used when auto_create=true",
          },
          address: {
            type: "string",
            description: "Optional street address used when auto_create=true",
          },
          city: {
            type: "string",
            description: "Optional city used when auto_create=true",
          },
          postal_code: {
            type: "string",
            description: "Optional postal code used when auto_create=true",
          },
          payment_term_days: {
            type: "number",
            description: "Optional payment term in days used when auto_create=true",
          },
          is_physical_entity: {
            type: "boolean",
            description:
              "Optional flag for natural persons (füüsiline isik) used when auto_create=true",
          },
        },
      },
      handler: async (params: unknown) => {
        const args = parseToolArgs(resolveSupplierSchema, params);
        const [clients, own] = await Promise.all([
          client.getAllPages<ClientRecord>("/v1/clients"),
          loadOwnCompanyIdentity(client),
        ]);

        const resolved = resolveSupplierMatch(
          {
            reg_code: args.reg_code,
            vat_no: args.vat_no,
            iban: args.iban,
            name: args.name,
            name_threshold: args.name_threshold,
          },
          clients,
          own,
        );

        if (args.auto_create && resolved.status === "not_found") {
          if (!args.name?.trim()) {
            throw new Error("auto_create requires a non-empty name");
          }
          const normalizedInputName = stripLegalForms(args.name);
          const excludedOwnSet = new Set(resolved.excluded_own_company_ids);
          const matchesExcludedOwnClient =
            normalizedInputName !== "" &&
            clients.some(
              (c) => excludedOwnSet.has(c.id) && stripLegalForms(c.name) === normalizedInputName,
            );
          if (isOwnCompanyName(args.name, own) || matchesExcludedOwnClient) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify(
                    {
                      ...resolved,
                      warnings: [
                        ...resolved.warnings,
                        "Skipped auto_create because input name matches your own company.",
                      ],
                      created: false,
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          }

          const safeRegCode =
            args.reg_code && !own.regCodes.includes(normalizeCode(args.reg_code))
              ? args.reg_code
              : undefined;
          const safeVatNo =
            args.vat_no && !own.vatNumbers.includes(normalizeVatNo(args.vat_no))
              ? args.vat_no
              : undefined;
          const safeIban =
            args.iban && !own.ibans.includes(normalizeIban(args.iban)) ? args.iban : undefined;

          const apiParams = buildCreateClientApiParams({
            name: args.name.trim(),
            reg_code: safeRegCode,
            vat_no: safeVatNo,
            bank_account: safeIban,
            country_code: args.country_code,
            email: args.email,
            phone: args.phone,
            address: args.address,
            city: args.city,
            postal_code: args.postal_code,
            payment_term_days: args.payment_term_days,
            is_physical_entity: args.is_physical_entity,
            is_supplier: true,
            is_buyer: false,
          });

          const created = (await client.post<Client>(
            "/v1/clients",
            apiParams,
          )) as unknown as Client;
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    status: "created",
                    method: "auto_create",
                    confidence: 1,
                    created: true,
                    match: created,
                    candidates: [],
                    excluded_own_company_ids: resolved.excluded_own_company_ids,
                    warnings: resolved.warnings,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  ...resolved,
                  created: false,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    },

    find_client_by_code: {
      description:
        "Look up a client directly by registry code or Estonian personal ID code. " +
        "Uses server-side filtering on /v1/clients when supported, and falls back to exact client-side filtering otherwise. Read-only.",
      inputSchema: {
        type: "object" as const,
        properties: {
          code: {
            type: "string",
            description: "Registry code (e.g. 8-digit Estonian business code) or personal ID code",
          },
          is_supplier: {
            type: "boolean",
            description: "Optional filter to only include suppliers",
          },
          is_buyer: {
            type: "boolean",
            description: "Optional filter to only include buyers",
          },
        },
        required: ["code"],
      },
      handler: async (params: unknown) => {
        const args = parseToolArgs(findClientByCodeSchema, params);
        const normalizedTarget = normalizeCode(args.code);
        const baseParams: Record<string, string | number | boolean | undefined> = {
          ...(args.is_supplier !== undefined ? { is_supplier: args.is_supplier } : {}),
          ...(args.is_buyer !== undefined ? { is_buyer: args.is_buyer } : {}),
        };

        let fetched: ClientRecord[];
        let filterMode: "server" | "client" = "server";

        try {
          fetched = await client.getAllPages<ClientRecord>("/v1/clients", {
            ...baseParams,
            code: args.code,
          });
        } catch (err) {
          if (
            err instanceof EFinancialsApiError &&
            (err.httpStatus === 400 || err.httpStatus === 422)
          ) {
            filterMode = "client";
            fetched = await client.getAllPages<ClientRecord>("/v1/clients", baseParams);
          } else {
            throw err;
          }
        }

        const matches = fetched.filter(
          (c) => normalizeCode(readClientRegCode(c)) === normalizedTarget,
        );
        if (filterMode === "server" && matches.length < fetched.length) {
          filterMode = "client";
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  code: args.code,
                  count: matches.length,
                  filter_mode: filterMode,
                  clients: matches,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    },

    suggest_booking: {
      description:
        "Suggest purchase-invoice line treatment (purchase article, accounts, dimensions, vat_rate_dropdown, " +
        "vat_accounts_id, cl_vat_articles_id, reversed_vat_id) from a supplier's most recent similar CONFIRMED " +
        "purchase invoices. Confirmed history outranks any other source; optional description text selects among " +
        "distinct historical patterns by similarity. Includes reverse-charge auto-detection with a recorded reason " +
        "and reports which source invoice(s) the suggestion came from. Read-only.",
      inputSchema: {
        type: "object" as const,
        properties: {
          clients_id: {
            type: "number",
            description: "Supplier client ID",
          },
          description: {
            type: "string",
            description:
              "Optional invoice or line-item description used to match among different historical line patterns and detect explicit reverse-charge phrases",
          },
          max_invoices: {
            type: "number",
            description: `Maximum number of recent confirmed purchase invoices to inspect (default: ${DEFAULT_HISTORY_INVOICES}, max: ${MAX_HISTORY_INVOICES})`,
          },
        },
        required: ["clients_id"],
      },
      handler: async (params: unknown) => {
        const args = parseToolArgs(suggestBookingSchema, params);
        const limit = args.max_invoices ?? DEFAULT_HISTORY_INVOICES;

        const [purchases, supplierResult, vatRegResult] = await Promise.all([
          client.getAllPages<PurchaseInvoiceWithItems>("/v1/purchase_invoices", {
            clients_id: args.clients_id,
            status: "CONFIRMED",
          }),
          client.get<ClientRecord>(`/v1/clients/${args.clients_id}`).catch(() => null),
          isCompanyVatRegistered(client).catch(() => false),
        ]);

        const confirmedForSupplier = purchases
          .filter((p) => p.status === "CONFIRMED" && p.clients_id === args.clients_id)
          .sort((a, b) => {
            const cmp = invoiceDateKey(b).localeCompare(invoiceDateKey(a));
            return cmp !== 0 ? cmp : b.id - a.id;
          })
          .slice(0, limit);

        const hydrated = await hydratePurchaseInvoiceItems(client, confirmedForSupplier);
        const supplier = supplierResult as unknown as ClientRecord | null;

        const result = suggestDetailedBookingFromHistory(hydrated, {
          clients_id: args.clients_id,
          description: args.description,
          supplierCountryCode: supplier ? readClientCountryCode(supplier) : null,
          supplierVatNo: supplier ? readClientVatNo(supplier) : null,
          isCompanyVatRegistered: vatRegResult,
          clientName: supplier?.name ?? null,
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      },
    },
  };
}
