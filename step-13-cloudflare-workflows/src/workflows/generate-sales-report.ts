import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepEvent,
} from "cloudflare:workers";
import { forTenant } from "../db/client.js";
import { combineReportPages, readReportPage } from "../reports/query.js";
import {
  createSalesReportRecord,
  getSalesReport,
  markReportFailed,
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
  MAX_REPORT_PAGES,
  REPORT_APPROVAL_TIMEOUT,
  type ReportTotals,
  SALES_REPORT_APPROVAL_EVENT,
  type SalesReportApprovalPayload,
  type SalesReportData,
  type SalesReportRunResult,
  type SalesReportWorkflowParams,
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
  | { ok: false; reason: string }
  | {
      ok: false;
      alreadyCompleted: {
        summary: string;
        totals: ReportTotals;
        publishedAt: string;
      };
    };

type PageStepResult =
  | { refused: string }
  | { page: Awaited<ReturnType<typeof readReportPage>> };

type SaveStepResult =
  | { ok: true; summary: string; totals: ReportTotals }
  | { ok: false; reason: string };

type PublishStepResult =
  | { status: "completed"; summary: string; totals: ReportTotals; publishedAt: string }
  | { status: "refused"; reason: string };

/**
 * Durable year-end sales report.
 *
 * Every step is named and its result is saved by Workflows, so a crash or a
 * redeploy resumes after the last finished step. Each step below is idempotent:
 * reads are pure, progress uses GREATEST, the report write is an upsert, the
 * approval wait is consumed once, and publishing keeps the first timestamp.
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
    const { reportId, year } = event.payload;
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
      return { status: "refused", reportId, year, reason: loaded.reason };
    }

    const route = loaded.route;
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
          `The ${year} report needs more than ${MAX_REPORT_PAGES} pages. ` +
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

        const report: SalesReportData = combineReportPages(year, pages, generatedAt);
        await saveGeneratedReport(route, reportId, report);
        return { ok: true, summary: report.summary, totals: report.totals };
      },
    );

    if (!saved.ok) {
      return { status: "refused", reportId, year, reason: saved.reason };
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
