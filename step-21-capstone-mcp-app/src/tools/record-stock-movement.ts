import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { recordStockMovement } from "../db/inventory-queries.js";
import { guardToolAccess } from "../security/guard.js";
import { requireTenantContext } from "../tenant/context.js";
import { toToolError } from "./errors.js";

const InputSchema = z.object({
  sku: z.string().trim().min(1).max(64).describe("Product SKU to adjust"),
  delta: z
    .number()
    .int()
    .refine((n) => n !== 0 && Math.abs(n) <= 100000, {
      message: "delta must be non-zero and within +/-100,000",
    })
    .describe("Positive to add stock, negative to deduct stock"),
  reason: z.enum(["receive", "sale", "adjustment", "return"]),
  referenceNote: z.string().trim().max(500).optional(),
});

const OutputSchema = z.object({
  orgId: z.string(),
  sku: z.string(),
  productName: z.string(),
  previousOnHand: z.number().int(),
  delta: z.number().int(),
  newOnHand: z.number().int(),
  reason: z.string(),
});

export function registerRecordStockMovementTool(server: McpServer): void {
  server.registerTool(
    "record_stock_movement",
    {
      title: "Record Stock Movement",
      description:
        "Atomically adjusts on-hand stock for a SKU and records an audit movement (receive, sale, adjustment, return). Available to staff and managers.",
      inputSchema: InputSchema,
      outputSchema: OutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const ctx = requireTenantContext();
        const denied = await guardToolAccess(ctx, {
          tool: "record_stock_movement",
          scope: "mcp:write",
        });
        if (denied) return denied;

        const result = await recordStockMovement(ctx, args);
        return {
          structuredContent: { orgId: ctx.orgId, ...result },
          content: [
            {
              type: "text",
              text: `Recorded ${result.reason} (${result.delta > 0 ? "+" : ""}${result.delta}) for ${result.sku} (${result.productName}): ${result.previousOnHand} -> ${result.newOnHand} on hand.`,
            },
          ],
        };
      } catch (error) {
        return toToolError(error, "record_stock_movement");
      }
    },
  );
}
