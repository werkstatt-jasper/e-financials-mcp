import type { ApiResponse, EFinancialsClient } from "../client.js";
import { resolveFileInput } from "../resolve-file-input.js";
import type { ApiFile } from "../types/journal.js";

export const DOCUMENT_ENTITY_TYPES = [
  "purchase_invoice",
  "sale_invoice",
  "journal",
  "transaction",
] as const;

export type DocumentEntityType = (typeof DOCUMENT_ENTITY_TYPES)[number];

export interface DocumentEntitySpec {
  resourcePath: string;
  label: string;
}

export const DOCUMENT_ENTITY_SPECS: Record<DocumentEntityType, DocumentEntitySpec> = {
  purchase_invoice: { resourcePath: "purchase_invoices", label: "purchase invoice" },
  sale_invoice: { resourcePath: "sale_invoices", label: "sales invoice" },
  journal: { resourcePath: "journals", label: "journal" },
  transaction: { resourcePath: "transactions", label: "transaction" },
};

export function documentUserPath(entityType: DocumentEntityType, id: number): string {
  return `/v1/${DOCUMENT_ENTITY_SPECS[entityType].resourcePath}/${id}/document_user`;
}

export async function getEntityDocument(
  client: EFinancialsClient,
  entityType: DocumentEntityType,
  id: number,
): Promise<ApiResponse<ApiFile>> {
  return client.get<ApiFile>(documentUserPath(entityType, id));
}

export interface AttachEntityDocumentResult {
  filename: string;
  message: string;
  response: ApiResponse<unknown>;
}

export async function attachEntityDocument(
  client: EFinancialsClient,
  entityType: DocumentEntityType,
  id: number,
  filePath: string,
  options?: { filename?: string },
): Promise<AttachEntityDocumentResult> {
  const { buffer, filename } = await resolveFileInput(filePath, {
    filename: options?.filename,
  });
  const base64Content = buffer.toString("base64");
  const response = await client.put(documentUserPath(entityType, id), {
    name: filename,
    contents: base64Content,
  });
  const label = DOCUMENT_ENTITY_SPECS[entityType].label;
  return {
    filename,
    message: `File "${filename}" uploaded to ${label} ${id}`,
    response,
  };
}

export async function deleteEntityDocument(
  client: EFinancialsClient,
  entityType: DocumentEntityType,
  id: number,
): Promise<ApiResponse<unknown>> {
  return client.delete(documentUserPath(entityType, id));
}
