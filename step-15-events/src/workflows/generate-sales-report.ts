import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepEvent,
} from "cloudflare:workers";
import { forTenant } from "../db/client.js";
import {
  combineReportPages,
  countReportOrders,
  readReportPage,
} from "../reports/query.js";
import {
  createSalesReportRecord,
  getSalesReport,
  markReportCancelled,
  markReportConfirmationAccepted,
  markReportFailed,
  markReportInputRequired,
  markReportPublishing,
  markReportPublished,
  markReportRefused,
  saveGeneratedReport,
  updateReportProgressWithRunner,
} from "../reports/store.js";
import {
  evaluatePublishAuthority,
  lookupReportActor,
  lookupReportTenantRoute,
  type ReportTenantRoute,
} from "../reports/tenant.js";
import {
  LARGE_REPORT_MAX_DAYS,
  MAX_REPORT_PAGES,
  REPORT_APPROVAL_TIMEOUT,
  REPORT_CONFIRMATION_TIMEOUT,
  type ReportTotals,
  resolveReportRange,
  SALES_REPORT_APPROVAL_EVENT,
  SALES_REPORT_CONFIRMATION_EVENT,
  type SalesReportApprovalPayload,
  type SalesReportConfirmationPayload,
  type SalesReportData,
  type SalesReportRunResult,
  type SalesReportWorkflowParams,
  type TaskInputRequests,
} from "../reports/types.js";
import type { TenantEnvelope } from "../tenant/helpers.js";
import { validateTenantEnvelope } from "../tenant/helpers.js";
import { logTenantEvent } from "../tenant/logger.js";

const STEP_CONFIG = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

type LoadTenantResult =
  | { ok: true; route: ReportTenantRoute }
  | { ok: false; reason: string; cancelled?: boolean }
  | {
      ok: false;
      alreadyCompleted: {
        summary: string;
        totals: ReportTotals;
        publishedAt: string;
      };
    };

type ScopeCheckResult =
  | { ok: true; estimatedOrders: number }
  | { ok: false; reason: string };

type ConfirmationCheckResult =
  | { ok: true }
  | { ok: false; reason: string };

type PageStepResult =
  | { refused: string }
  | { page: Awaited<ReturnType<typeof readReportPage>> };

type SaveStepResult =
  | { ok: true; summary: string; totals: ReportTotals }
  | { ok: false; reason: string };

type PublishStepResult =
  | { status: "completed"; summary: string; totals: ReportTotals; publishedAt: string }
  | { status: "refused"; reason: string }
  | { status: "cancelled"; reason: string };

/**
 * Durable sales report Workflow, backing both the step 14 MCP Tasks extension
 * (`generate_sales_report`) and the step 13 fallback tools (`start_sales_report`).
 *
 * Every step is named and its result is saved by Workflows, so a crash or a
 * redeploy resumes after the last finished step.
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportWorkflowParams
> {
  async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ): Promise<SalesReportRunResult> {
    // Durable params outlive the request, so re-check the identity shape before
    // any step uses it. A malformed envelope fails closed instead of touching
    // another company's data.
    const envelope = validateTenantEnvelope(event.payload.envelope);
    const { reportId } = event.payload;
    const range = resolveReportRange({
      year: event.payload.year,
      fromDate: event.payload.fromDate,
      toDate: event.payload.toDate,
    });
    const year = range.year;
    const fromDate = event.payload.fromDate ?? range.fromDate;
    const toDate = event.payload.toDate ?? range.toDate;
    const spanDays = event.payload.spanDays ?? range.spanDays;
    const requireApproval = event.payload.requireApproval ?? true;
    const generatedAt = event.timestamp.toISOString();

    const loaded = await step.do(
      "load-tenant",
      STEP_CONFIG,
      async (): Promise<LoadTenantResult> => {
        const route = await lookupReportTenantRoute(this.env.AUTH_DB, envelope.orgId);

        const existing = await getSalesReport(route, reportId);
        if (existing?.status === "completed" && existing.report && existing.publishedAt) {
          return {
            ok: false,
            alreadyCompleted: {
              summary: existing.summary ?? existing.report.summary,
              totals: existing.report.totals,
              publishedAt: existing.publishedAt,
            },
          };
        }
        if (existing?.status === "cancelled") {
          return {
            ok: false,
            cancelled: true,
            reason: existing.cancellationReason ?? "The report task was cancelled.",
          };
        }

        const actor = await lookupReportActor(
          this.env.AUTH_DB,
          envelope.orgId,
          envelope.userId,
        );
        if (!actor.ok) {
          await markReportRefused(route, reportId, actor.reason, "load-tenant");
          return { ok: false, reason: actor.reason };
        }

        if (!existing) {
          await createSalesReportRecord(route, {
            reportId,
            year,
            userId: envelope.userId,
            fromDate,
            toDate,
            spanDays,
          });
        } else if (
          existing.year !== year ||
          existing.createdByUserId !== envelope.userId
        ) {
          const reason =
            "The Workflow parameters do not match the report record, so the report was not generated.";
          await markReportRefused(route, reportId, reason, "load-tenant");
          return { ok: false, reason };
        }

        return { ok: true, route };
      },
    );

    if ("alreadyCompleted" in loaded) {
      return {
        status: "completed",
        reportId,
        year,
        summary: loaded.alreadyCompleted.summary,
        totals: loaded.alreadyCompleted.totals,
        publishedAt: loaded.alreadyCompleted.publishedAt,
      };
    }

    if (!loaded.ok) {
      return loaded.cancelled
        ? { status: "cancelled", reportId, year, reason: loaded.reason }
        : { status: "refused", reportId, year, reason: loaded.reason };
    }

    const route = loaded.route;

    // Multi-year reports (> 366 days) move to `input_required` with an
    // elicitation form stating the size and wait for `tasks/update`.
    if (spanDays > LARGE_REPORT_MAX_DAYS) {
      const scope = await step.do(
        "check-report-scope",
        STEP_CONFIG,
        async (): Promise<ScopeCheckResult> => {
          const actor = await lookupReportActor(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!actor.ok) {
            await markReportCancelled(
              route,
              reportId,
              actor.reason,
              "check-report-scope",
              envelope.userId,
            );
            return { ok: false, reason: actor.reason };
          }

          const estimatedOrders = await forTenant(route, (tx) =>
            countReportOrders(tx, {
              orgId: envelope.orgId,
              fromDate,
              toDate,
            }),
          );

          const monthsApprox = Math.max(1, Math.round(spanDays / 30));
          const inputRequests: TaskInputRequests = {
            confirm_large_report: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message:
                  `This report covers ${monthsApprox} months (${spanDays} days, ${fromDate} to ${toDate}) ` +
                  `with ${estimatedOrders} non-cancelled order(s), which is more than one year. ` +
                  "Confirm to run this multi-year sales report.",
                requestedSchema: {
                  type: "object",
                  properties: {
                    confirm: {
                      type: "boolean",
                      title: "Confirm multi-year report",
                      description: `Run the ${spanDays}-day report covering ${estimatedOrders} order(s).`,
                    },
                  },
                  required: ["confirm"],
                },
              },
            },
          };

          await markReportInputRequired(route, reportId, {
            estimatedOrders,
            currentStep: "wait-for-large-range-confirmation",
            inputRequests,
          });

          return { ok: true, estimatedOrders };
        },
      );

      if (!scope.ok) {
        return { status: "cancelled", reportId, year, reason: scope.reason };
      }

      logTenantEvent("info", "sales_report_input_required", {
        requestId: envelope.requestId,
        orgId: envelope.orgId,
        userId: envelope.userId,
        reportId,
        spanDays,
        estimatedOrders: scope.estimatedOrders,
      });

      let confirmation: WorkflowStepEvent<SalesReportConfirmationPayload>;
      try {
        confirmation = await step.waitForEvent<SalesReportConfirmationPayload>(
          "wait-for-large-range-confirmation",
          {
            type: SALES_REPORT_CONFIRMATION_EVENT,
            timeout: REPORT_CONFIRMATION_TIMEOUT,
          },
        );
      } catch {
        const reason = `No confirmation arrived within ${REPORT_CONFIRMATION_TIMEOUT}, so the multi-year report task was cancelled.`;
        await step.do("cancel-on-confirmation-timeout", STEP_CONFIG, async () => {
          await markReportCancelled(route, reportId, reason, "confirmation-timeout");
        });
        return { status: "cancelled", reportId, year, reason };
      }

      const confirmed = await step.do(
        "verify-confirmation",
        STEP_CONFIG,
        async (): Promise<ConfirmationCheckResult> => {
          const payload = confirmation.payload;
          const matchesStarter =
            payload?.reportId === reportId &&
            payload?.orgId === envelope.orgId &&
            payload?.respondedByUserId === envelope.userId;

          if (!matchesStarter) {
            const reason =
              "The confirmation answer did not match the company and user who started the task, so the task was cancelled.";
            await markReportCancelled(
              route,
              reportId,
              reason,
              "confirmation-identity-check",
            );
            return { ok: false, reason };
          }

          // Authority at run time: re-check D1 when the answer arrives.
          // If the starter was removed while the task waited in `input_required`,
          // cancel the task with a clear reason instead of continuing.
          const actor = await lookupReportActor(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!actor.ok) {
            await markReportCancelled(
              route,
              reportId,
              actor.reason,
              "confirmation-actor-check",
              envelope.userId,
            );
            return { ok: false, reason: actor.reason };
          }

          if (payload.action !== "accept" || payload.confirm !== true) {
            const reason =
              "Multi-year report cancelled because the user declined confirmation.";
            await markReportCancelled(
              route,
              reportId,
              reason,
              "confirmation-declined",
              payload.respondedByUserId,
            );
            return { ok: false, reason };
          }

          await markReportConfirmationAccepted(route, reportId, envelope.userId);
          return { ok: true };
        },
      );

      if (!confirmed.ok) {
        return { status: "cancelled", reportId, year, reason: confirmed.reason };
      }
    }

    const pages: Awaited<ReturnType<typeof readReportPage>>[] = [];
    let cursor: string | null = null;

    for (let pageNumber = 1; pageNumber <= MAX_REPORT_PAGES; pageNumber += 1) {
      const pageCursor = cursor;
      const result = await step.do(
        `read-orders-page-${pageNumber}`,
        STEP_CONFIG,
        async (): Promise<PageStepResult> => {
          // Re-check the starter before every page, because a long report can
          // outlive their membership. A removed starter stops the run cleanly.
          const actor = await lookupReportActor(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!actor.ok) {
            await markReportRefused(route, reportId, actor.reason, "read-orders");
            return { refused: actor.reason };
          }

          return forTenant(route, async (tx) => {
            const page = await readReportPage(tx, {
              orgId: envelope.orgId,
              year,
              fromDate,
              toDate,
              cursor: pageCursor,
              pageNumber,
            });

            const ordersBefore = pages.reduce((sum, p) => sum + p.ordersRead, 0);
            await updateReportProgressWithRunner(tx, envelope.orgId, reportId, {
              currentStep: `read-orders-page-${pageNumber}`,
              ordersRead: ordersBefore + page.ordersRead,
              pagesRead: pageNumber,
            });
            return { page };
          });
        },
      );

      if ("refused" in result) {
        return { status: "refused", reportId, year, reason: result.refused };
      }

      pages.push(result.page);
      cursor = result.page.nextCursor;

      if (!result.page.hasMore) {
        break;
      }

      if (pageNumber === MAX_REPORT_PAGES) {
        const reason =
          `The ${fromDate} to ${toDate} report needs more than ${MAX_REPORT_PAGES} pages. ` +
          "Split it into smaller date ranges (for example by quarter) and try again.";
        await step.do("refuse-too-many-pages", STEP_CONFIG, async () => {
          await markReportFailed(route, reportId, reason, "read-orders");
        });
        return { status: "refused", reportId, year, reason };
      }
    }

    const saved = await step.do(
      "combine-and-save-report",
      STEP_CONFIG,
      async (): Promise<SaveStepResult> => {
        // A write is consequential, so check authority again right before it.
        const actor = await lookupReportActor(
          this.env.AUTH_DB,
          envelope.orgId,
          envelope.userId,
        );
        if (!actor.ok) {
          await markReportRefused(route, reportId, actor.reason, "combine-and-save");
          return { ok: false, reason: actor.reason };
        }

        const report: SalesReportData = combineReportPages(year, pages, generatedAt, {
          from: fromDate,
          to: toDate,
        });
        await saveGeneratedReport(route, reportId, report);
        return { ok: true, summary: report.summary, totals: report.totals };
      },
    );

    if (!saved.ok) {
      return { status: "refused", reportId, year, reason: saved.reason };
    }

    // Step 14 MCP Tasks path (`generate_sales_report`): auto-publish once the
    // starter's membership is re-checked, so `tasks/get` returns `completed`
    // with the saved report without requiring a separate `approve_report` call.
    if (!requireApproval) {
      const published = await step.do(
        "publish-task-report",
        STEP_CONFIG,
        async (): Promise<PublishStepResult> => {
          const actor = await lookupReportActor(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!actor.ok) {
            await markReportCancelled(
              route,
              reportId,
              actor.reason,
              "publish-task-report",
              envelope.userId,
            );
            return { status: "cancelled", reason: actor.reason };
          }

          const nowIso = new Date().toISOString();
          const row = await markReportPublished(route, reportId, {
            approvedByUserId: envelope.userId,
            approvedAt: nowIso,
          });
          if (row?.status === "cancelled") {
            return {
              status: "cancelled",
              reason: row.cancellationReason ?? "The report task was cancelled.",
            };
          }
          if (row?.status === "refused") {
            return {
              status: "refused",
              reason:
                row.refusalReason ??
                "The report was refused before it could be published.",
            };
          }
          return {
            status: "completed",
            summary: row?.summary ?? saved.summary,
            totals: row?.report?.totals ?? saved.totals,
            publishedAt: row?.publishedAt ?? nowIso,
          };
        },
      );

      if (published.status === "cancelled") {
        return { status: "cancelled", reportId, year, reason: published.reason };
      }
      if (published.status === "refused") {
        return { status: "refused", reportId, year, reason: published.reason };
      }

      logTenantEvent("info", "sales_report_task_completed", {
        requestId: envelope.requestId,
        orgId: envelope.orgId,
        userId: envelope.userId,
        reportId,
        year,
        fromDate,
        toDate,
      });

      return {
        status: "completed",
        reportId,
        year,
        summary: published.summary,
        totals: published.totals,
        publishedAt: published.publishedAt,
      };
    }

    logTenantEvent("info", "sales_report_waiting_for_approval", {
      requestId: envelope.requestId,
      orgId: envelope.orgId,
      userId: envelope.userId,
      reportId,
      year,
      ordersRead: pages.reduce((sum, page) => sum + page.ordersRead, 0),
      pages: pages.length,
    });

    // A short durable sleep demonstrates the other pause primitive: the instance
    // holds no CPU while it sleeps. A real report can sleep between pages to be
    // gentle on Neon; keeping it short here makes the demo responsive.
    await step.sleep("pause-before-approval", "2 seconds");

    let approval: WorkflowStepEvent<SalesReportApprovalPayload>;
    try {
      approval = await step.waitForEvent<SalesReportApprovalPayload>(
        "wait-for-approval",
        {
          type: SALES_REPORT_APPROVAL_EVENT,
          timeout: REPORT_APPROVAL_TIMEOUT,
        },
      );
    } catch {
      const reason = `No company admin approved the ${year} report within ${REPORT_APPROVAL_TIMEOUT}, so it was not published.`;
      await step.do("refuse-on-approval-timeout", STEP_CONFIG, async () => {
        await markReportRefused(route, reportId, reason, "approval-timeout");
      });
      return { status: "refused", reportId, year, reason };
    }

    const payload = approval.payload;
    const approvalValid =
      typeof payload?.approvedByUserId === "string" &&
      payload.approvedByUserId.trim().length > 0 &&
      payload.reportId === reportId &&
      payload.orgId === envelope.orgId &&
      typeof payload.approvedAt === "string";

    if (!approvalValid) {
      const reason =
        "The approval event did not match this report and company, so the report was not published.";
      await step.do("refuse-mismatched-approval", STEP_CONFIG, async () => {
        await markReportRefused(route, reportId, reason, "approval-check");
      });
      return { status: "refused", reportId, year, reason };
    }

    const publish = await step.do(
      "publish-report",
      STEP_CONFIG,
      async (): Promise<PublishStepResult> => {
        // Authority at run time: re-read both people from D1 immediately before
        // the report becomes visible. A demoted approver or a removed starter
        // refuses the report instead of publishing it.
        const authority = await evaluatePublishAuthority(
          this.env.AUTH_DB,
          envelope.orgId,
          payload.approvedByUserId,
          envelope.userId,
        );

        if (!authority.ok) {
          await markReportRefused(route, reportId, authority.reason, "publish-report");
          return { status: "refused", reason: authority.reason };
        }

        await markReportPublishing(
          route,
          reportId,
          payload.approvedByUserId,
          payload.approvedAt,
        );
        const published = await markReportPublished(route, reportId, {
          approvedByUserId: payload.approvedByUserId,
          approvedAt: payload.approvedAt,
        });

        if (published?.status === "refused") {
          return {
            status: "refused",
            reason:
              published.refusalReason ??
              "The report was refused before it could be published.",
          };
        }

        return {
          status: "completed",
          summary: published?.summary ?? saved.summary,
          totals: published?.report?.totals ?? saved.totals,
          publishedAt: published?.publishedAt ?? payload.approvedAt,
        };
      },
    );

    if (publish.status === "refused") {
      return { status: "refused", reportId, year, reason: publish.reason };
    }
    if (publish.status === "cancelled") {
      return { status: "cancelled", reportId, year, reason: publish.reason };
    }

    logTenantEvent("info", "sales_report_published", {
      requestId: envelope.requestId,
      orgId: envelope.orgId,
      userId: envelope.userId,
      reportId,
      year,
      approvedByUserId: payload.approvedByUserId,
    });

    return {
      status: "completed",
      reportId,
      year,
      summary: publish.summary,
      totals: publish.totals,
      publishedAt: publish.publishedAt,
    };
  }
}

/** Kept next to the Workflow so the envelope contract is visible in one place. */
export type { TenantEnvelope };
