import { z } from "zod";

export const draftItemSchema = z.object({
  sku: z
    .string()
    .trim()
    .min(1, "SKU is required.")
    .max(40, "SKU must be 40 characters or fewer.")
    .describe("Product SKU (e.g. 'GRN-001'). Prices are read from the company catalog at submit time."),
  quantity: z
    .number()
    .int("Quantity must be an integer.")
    .min(1, "Quantity must be at least 1.")
    .max(10000, "Quantity must be 10000 or fewer per line item.")
    .describe("Positive integer quantity. Re-adding the same SKU merges the quantities."),
});

/**
 * The shared shape returned by add_to_draft and view_draft. `hasDraft` is false
 * when the user has no draft (or the 24-hour alarm already removed it).
 */
export const draftStateSchema = z.object({
  orgId: z.string(),
  hasDraft: z.boolean(),
  customerId: z.string().nullable(),
  customerEmail: z.string().nullable(),
  orderRef: z.string().nullable(),
  orderDate: z.string().nullable(),
  status: z.enum(["pending", "confirmed"]),
  items: z.array(draftItemSchema),
  totalQuantity: z.number().int(),
  updatedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
  cacheScope: z.literal("private"),
});

export interface DraftState {
  orgId: string;
  hasDraft: boolean;
  customerId: string | null;
  customerEmail: string | null;
  orderRef: string | null;
  orderDate: string | null;
  status: "pending" | "confirmed";
  items: Array<{ sku: string; quantity: number }>;
  totalQuantity: number;
  updatedAt: string | null;
  expiresAt: string | null;
  cacheScope: "private";
}

/** Formats a draft for the model, without dumping raw storage internals. */
export function formatDraft(draft: {
  customerId: string | null;
  customerEmail: string | null;
  orderRef: string | null;
  orderDate: string | null;
  status: "pending" | "confirmed";
  items: Array<{ sku: string; quantity: number }>;
  updatedAt: string;
  expiresAt: string;
} | null): string {
  if (!draft || draft.items.length === 0) {
    return "No draft order is open. Use add_to_draft to start one.";
  }

  const customer = draft.customerId
    ? `customer ID ${draft.customerId}`
    : draft.customerEmail
      ? `customer ${draft.customerEmail}`
      : "no customer set yet";
  const lines = draft.items.map((item) => `- ${item.sku} × ${item.quantity}`);

  return [
    `Draft order (${customer}, status=${draft.status}):`,
    ...lines,
    `Total units: ${draft.items.reduce((sum, item) => sum + item.quantity, 0)}.`,
    `Last touched: ${draft.updatedAt}.`,
    `Draft expires: ${draft.expiresAt}.`,
    "Use view_draft to review, add_to_draft to change it, submit_draft to save it, or clear_draft to discard it.",
  ].join("\n");
}
