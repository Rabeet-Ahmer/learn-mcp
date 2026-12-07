import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  DataTable,
  KpiGrid,
  NoticeBanner,
  StatusBadge,
  WidgetShell,
  type TableColumn,
} from "../shared/components.js";
import { defaultParseToolResult, useMcpApp } from "../shared/runtime.js";

type ReportTotals = { orderCount: number; unitsSold: number; totalRevenuePkr: string };
type ReportMonth = { month: string; orderCount: number; unitsSold: number; revenuePkr: string };
type ReportProduct = { sku: string; productName: string; categoryName: string; unitsSold: number; revenuePkr: string };
type ImportFailure = { rowNumber: number; reason: string; rawRow: string | null };

type SalesReportData = {
  year: number;
  range: { from: string; to: string };
  totals: ReportTotals;
  monthly: ReportMonth[];
  topProducts: ReportProduct[];
  ordersRead: number;
  pagesRead: number;
  summary: string;
};

type TaskOrImportPayload = {
  orgId?: string;
  taskId?: string;
  reportId?: string;
  importId?: string;
  year?: number;
  fromDate?: string;
  toDate?: string;
  status?: string;
  currentStep?: string;
  progressOrdersRead?: number;
  progressPagesRead?: number;
  totalRows?: number;
  processedRows?: number;
  succeededRows?: number;
  failedRows?: number;
  failures?: ImportFailure[];
  summary?: string | null;
  message?: string | null;
  refusalReason?: string | null;
  errorMessage?: string | null;
  requiresApproval?: boolean;
  report?: SalesReportData | null;
  task?: { taskId?: string; status?: string; statusMessage?: string };
};

const TERMINAL_STATUSES = new Set([
  "completed",
  "completed_with_errors",
  "refused",
  "failed",
  "cancelled",
]);

function parseTaskOrImport(result: unknown): TaskOrImportPayload | null {
  const base = defaultParseToolResult<TaskOrImportPayload>(result);
  if (base) return base;
  if (result && typeof result === "object") {
    const r = result as Record<string, any>;
    if (r.task && typeof r.task === "object") {
      return {
        taskId: r.task.taskId,
        reportId: r.task.taskId,
        status: r.task.status,
        message: r.task.statusMessage,
      };
    }
    const text = r.content?.find?.((c: any) => c?.type === "text")?.text;
    if (typeof text === "string") return { message: text };
  }
  return null;
}

const monthlyCols: Array<TableColumn<ReportMonth>> = [
  { key: "month", header: "Month", render: (m) => m.month },
  { key: "orders", header: "Orders", align: "right", render: (m) => m.orderCount },
  { key: "units", header: "Units", align: "right", render: (m) => m.unitsSold },
  { key: "rev", header: "Revenue (PKR)", align: "right", render: (m) => m.revenuePkr },
];

const productCols: Array<TableColumn<ReportProduct>> = [
  { key: "product", header: "Product", render: (p) => p.productName },
  { key: "sku", header: "SKU", render: (p) => p.sku },
  { key: "units", header: "Units", align: "right", render: (p) => p.unitsSold },
  { key: "rev", header: "Revenue (PKR)", align: "right", render: (p) => p.revenuePkr },
];

const failureCols: Array<TableColumn<ImportFailure>> = [
  { key: "row", header: "Row", align: "right", render: (f) => f.rowNumber },
  { key: "reason", header: "Reason", render: (f) => f.reason },
];

function TaskStatusApp() {
  const { payload, setPayload, error, setError, loading, ready, callServerTool } =
    useMcpApp<TaskOrImportPayload>({
      name: "TaskStatus",
      parse: parseTaskOrImport,
    });
  const [refreshing, setRefreshing] = useState(false);
  const [approving, setApproving] = useState(false);

  const importId = payload?.importId;
  const isImport = Boolean(importId);
  const reportId = payload?.reportId ?? payload?.taskId ?? payload?.task?.taskId;
  const status = payload?.status ?? payload?.task?.status ?? "working";

  const refreshStatus = useCallback(async () => {
    if (!ready) return;
    setRefreshing(true);
    try {
      const res = isImport
        ? await callServerTool("get_import_status", { importId })
        : await callServerTool("get_report_status", { reportId });
      const parsed = parseTaskOrImport(res);
      if (parsed) setPayload((prev) => ({ ...prev, ...parsed }));
    } catch (err: any) {
      setError(err?.message || "Failed to refresh status.");
    } finally {
      setRefreshing(false);
    }
  }, [ready, isImport, importId, reportId, callServerTool, setPayload, setError]);

  const approveReport = useCallback(async () => {
    if (!reportId) return;
    setApproving(true);
    try {
      const res = await callServerTool("approve_report", { reportId });
      const parsed = parseTaskOrImport(res);
      if (parsed) setPayload((prev) => ({ ...prev, ...parsed }));
      await refreshStatus();
    } catch (err: any) {
      setError(err?.message || "Failed to approve report.");
    } finally {
      setApproving(false);
    }
  }, [reportId, callServerTool, setPayload, setError, refreshStatus]);

  useEffect(() => {
    if ((!reportId && !importId) || TERMINAL_STATUSES.has(status)) return;
    const timer = setInterval(() => {
      void refreshStatus();
    }, 2500);
    return () => clearInterval(timer);
  }, [reportId, importId, status, refreshStatus]);

  const isDone = status === "completed" || status === "completed_with_errors";
  const isStopped = status === "cancelled" || status === "failed" || status === "refused";

  let progressPct = 20;
  if (isDone || isStopped) {
    progressPct = 100;
  } else if (isImport) {
    const total = Math.max(1, payload?.totalRows ?? 1);
    const proc = payload?.processedRows ?? 0;
    progressPct = Math.min(95, Math.max(10, Math.round((proc / total) * 100)));
  } else {
    const pagesRead = payload?.progressPagesRead ?? payload?.report?.pagesRead ?? 0;
    progressPct = Math.min(90, 15 + pagesRead * 20);
  }

  const title = isImport
    ? `Bulk Import ${importId}`
    : `Sales Report ${reportId ?? ""}`.trim();

  const subtitle = isImport
    ? `${payload?.processedRows ?? 0}/${payload?.totalRows ?? 0} rows processed`
    : payload?.fromDate && payload?.toDate
      ? `${payload.fromDate} to ${payload.toDate}`
      : payload?.year
        ? `Year ${payload.year}`
        : undefined;

  const report = payload?.report ?? null;

  return (
    <WidgetShell
      title={title}
      subtitle={subtitle}
      orgId={payload?.orgId}
      loading={loading}
      loadingText="Loading status…"
      error={error}
      badge={<StatusBadge status={status} />}
      actions={
        ready &&
        (reportId || importId) &&
        !TERMINAL_STATUSES.has(status) && (
          <button type="button" disabled={refreshing} onClick={() => void refreshStatus()}>
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        )
      }
    >
      <div className="section">
        <div>
          {payload?.summary ||
            payload?.message ||
            payload?.task?.statusMessage ||
            (isImport
              ? `Processed ${payload?.processedRows ?? 0} of ${payload?.totalRows ?? 0} CSV rows.`
              : `Step: ${payload?.currentStep ?? status}`)}
        </div>
        {!isImport && (
          <div className="subline">
            Step: {payload?.currentStep ?? status} · {payload?.progressOrdersRead ?? report?.ordersRead ?? 0} order(s) read ·{" "}
            {payload?.progressPagesRead ?? report?.pagesRead ?? 0} page(s)
          </div>
        )}
        <div
          className="progress-bar"
          role="progressbar"
          aria-valuenow={progressPct}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div
            className={`progress-fill ${isDone ? "done" : isStopped ? "stopped" : ""}`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      {status === "input_required" && (
        <div className="section">
          <NoticeBanner tone="warn">
            Confirmation required: this report covers more than one year of orders. Confirm in your client to continue or cancel.
          </NoticeBanner>
        </div>
      )}

      {(status === "waiting_for_approval" || payload?.requiresApproval) && (
        <div className="section">
          <NoticeBanner tone="warn">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span>Report generated and waiting for a company admin to approve and publish.</span>
              {ready && reportId && (
                <button type="button" className="primary" disabled={approving} onClick={() => void approveReport()}>
                  {approving ? "Approving…" : "Approve & Publish"}
                </button>
              )}
            </div>
          </NoticeBanner>
        </div>
      )}

      {(payload?.refusalReason || payload?.errorMessage) && (
        <div className="section">
          <NoticeBanner tone="error">{payload.refusalReason || payload.errorMessage}</NoticeBanner>
        </div>
      )}

      {isImport && (
        <>
          <div className="section">
            <KpiGrid
              ariaLabel="Import totals"
              items={[
                { label: "Total Rows", value: payload?.totalRows ?? 0 },
                { label: "Processed", value: payload?.processedRows ?? 0 },
                { label: "Succeeded", value: payload?.succeededRows ?? 0, tone: "good" },
                { label: "Failed", value: payload?.failedRows ?? 0, tone: (payload?.failedRows ?? 0) > 0 ? "bad" : "default" },
              ]}
            />
          </div>
          {Array.isArray(payload?.failures) && payload.failures.length > 0 && (
            <div className="section">
              <h2>Failed Rows</h2>
              <DataTable
                columns={failureCols}
                rows={payload.failures.slice(0, 10)}
                rowKey={(f) => String(f.rowNumber)}
                ariaLabel="Failed import rows"
              />
            </div>
          )}
        </>
      )}

      {report && (
        <>
          <div className="section">
            <KpiGrid
              ariaLabel="Report totals"
              items={[
                { label: "Orders", value: report.totals.orderCount },
                { label: "Units Sold", value: report.totals.unitsSold },
                { label: "Total Revenue", value: `${report.totals.totalRevenuePkr} PKR` },
              ]}
            />
          </div>
          {report.monthly.length > 0 && (
            <div className="section">
              <h2>Monthly Breakdown</h2>
              <DataTable
                columns={monthlyCols}
                rows={report.monthly}
                rowKey={(m) => m.month}
                ariaLabel="Monthly report breakdown"
              />
            </div>
          )}
          {report.topProducts.length > 0 && (
            <div className="section">
              <h2>Top Products</h2>
              <DataTable
                columns={productCols}
                rows={report.topProducts.slice(0, 5)}
                rowKey={(p) => p.sku}
                ariaLabel="Top products in report"
              />
            </div>
          )}
        </>
      )}
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatusApp />);
