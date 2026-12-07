import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { checkCompanyPlanAndUsage } from "../billing/guard.js";
import { checkWriteRateLimit } from "../durable-objects/client.js";
import { updateCompanyPlaybook } from "../playbook/store.js";
import { auditToolCall } from "../security/audit.js";
import {
  confirmationInputFields,
  confirmationOutputSchema,
  requireDestructiveConfirmation,
} from "../security/confirmation.js";
import { checkToolScope } from "../security/scopes.js";
import { requireTenantContext } from "../tenant/context.js";
import { toolError, toToolError } from "./errors.js";

const playbookLineSchema = z
  .string()
  .trim()
  .min(1, "Each playbook line must not be empty.")
  .max(200, "Each playbook line must be 200 characters or fewer.")
  .regex(/^[^\r\n]+$/, "Each playbook line must be a single line with no line breaks.");

const updateCompanyPlaybookInputSchema = z.object({
  salesTarget: z
    .number()
    .min(0, "salesTarget cannot be negative.")
    .max(1_000_000_000, "salesTarget exceeds the maximum allowed value.")
    .describe("The company's sales target for the review period, in its own currency."),
  productTerms: z
    .array(playbookLineSchema)
    .min(1, "Provide at least one product term.")
    .max(8, "Provide at most 8 product terms.")
    .describe("Short product or pricing terms the company sells by, one per array item."),
  signOffSteps: z
    .array(playbookLineSchema)
    .min(1, "Provide at least one sign-off step.")
    .max(8, "Provide at most 8 sign-off steps.")
    .describe("Approval steps in order, one per array item, for orders that need sign-off."),
  ...confirmationInputFields,
});

const companyPlaybookOutputSchema = z.union([
  z.object({
    orgId: z.string(),
    currency: z.string(),
    salesTarget: z.string().nullable(),
    productTerms: z.array(z.string()),
    signOffSteps: z.array(z.string()),
    version: z.number().int(),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
    source: z.enum(["neon", "default"]),
    cacheScope: z.literal("private"),
  }),
  confirmationOutputSchema,
]);

/**
 * Registers the admin-only `update_company_playbook` tool. The company always
 * comes from the verified token, never from an argument.
 */
export function registerUpdateCompanyPlaybookTool(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update Company Playbook",
      description:
        "Replace the active company's sales playbook: its sales target, product terms, and sign-off steps. Stored as plain data in Neon and rendered into the company-playbook skill at a new version. Admin-only: returns a 403 Forbidden error for a regular member.",
      inputSchema: updateCompanyPlaybookInputSchema,
      outputSchema: companyPlaybookOutputSchema,
      annotations: {
        title: "Update Company Playbook",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ salesTarget, productTerms, signOffSteps, requestState, confirmationToken, confirmationPhrase }, extra) => {
      const ctx = requireTenantContext();
      try {
        const scopeError = checkToolScope(ctx, "mcp:admin");
        if (scopeError) {
          auditToolCall({ ctx, tool: "update_company_playbook", outcome: "denied", reason: "missing_scope" });
          return toolError(scopeError);
        }

        const limited = await checkWriteRateLimit(ctx);
        if (limited) {
          auditToolCall({ ctx, tool: "update_company_playbook", outcome: "rate_limited" });
          return toolError(limited);
        }

        if (ctx.role !== "admin") {
          auditToolCall({ ctx, tool: "update_company_playbook", outcome: "denied", reason: "not_admin" });
          return toolError(
            "Forbidden (403): Only company admins can call update_company_playbook. Your current role in this company is 'member'.",
          );
        }

        const planDenied = await checkCompanyPlanAndUsage(ctx, { tool: "update_company_playbook" });
        if (planDenied) {
          return planDenied;
        }

        const confirmation = await requireDestructiveConfirmation({
          server,
          extra,
          ctx,
          toolName: "update_company_playbook",
          args: { salesTarget, productTerms, signOffSteps },
          expectedPhrase: "REPLACE",
          actionSummary: `This will replace the company playbook for ${ctx.orgId} (salesTarget=${salesTarget}, ${productTerms.length} product terms, ${signOffSteps.length} sign-off steps).`,
          requestState,
          confirmationToken,
          confirmationPhrase,
        });
        if (!confirmation.confirmed) {
          auditToolCall({ ctx, tool: "update_company_playbook", outcome: confirmation.status });
          return confirmation.result;
        }

        const updated = await updateCompanyPlaybook(ctx, {
          salesTarget,
          productTerms,
          signOffSteps,
        });

        auditToolCall({ ctx, tool: "update_company_playbook", outcome: "allowed" });

        const summary = [
          `Updated the company playbook for ${updated.orgId} to version ${updated.version}:`,
          `- Sales target: ${updated.salesTarget ?? "not set"} ${updated.currency}`,
          `- Product terms: ${updated.productTerms.length} recorded`,
          `- Sign-off steps: ${updated.signOffSteps.length} recorded`,
          "The company-playbook skill version changed, so the client asks for approval again.",
        ].join("\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            ...updated,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to update the company playbook right now. Retry update_company_playbook.",
        );
      }
    },
  );
}
