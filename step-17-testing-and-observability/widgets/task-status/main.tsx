import React, { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

type ReportTotals = {
  orderCount: number;
  unitsSold: number;
  totalRevenuePkr: string;
};

type ReportMonth = {
  month: string;
  orderCount: number;
  unitsSold: number;
  revenuePkr: string;
};

type ReportProduct = {
  sku: string;
  productName: string;
  categoryName: string;
  unitsSold: number;
  revenuePkr: string;
};

type ReportCustomer = {
  customerId: string;
  customerName: string;
  city: string;
  orderCount: number;
  totalSpendPkr: string;
};

type SalesReportData = {
  year: number;
  range: { from: string; to: string };
  totals: ReportTotals;
  monthly: ReportMonth[];
  topProducts: ReportProduct[];
  topCustomers: ReportCustomer[];
  ordersRead: number;
  pagesRead: number;
  summary: string;
};

type TaskPayload = {
  orgId?: string;
  taskId?: string;
  reportId?: string;
  year?: number;
  fromDate?: string;
  toDate?: string;
  spanDays?: number;
  status?: string;
  currentStep?: string;
  progressOrdersRead?: number;
  progressPagesRead?: number;
  summary?: string | null;
  message?: string | null;
  refusalReason?: string | null;
  errorMessage?: string | null;
  report?: SalesReportData | null;
  task?: {
    taskId?: string;
    status?: string;
    statusMessage?: string;
  };
};

const TERMINAL_STATUSES = new Set(["completed", "refused", "failed", "cancelled"]);

function getExtApps() {
  return (globalThis as any).ExtApps;
}

function parsePayload(result: any): TaskPayload | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as TaskPayload;
  }
  if (result.task && typeof result.task === "object") {
    return {
      taskId: result.task.taskId,
      reportId: result.task.taskId,
      status: result.task.status,
      message: result.task.statusMessage,
    };
  }
  const text = result.content?.find((c: any) => c?.type === "text")?.text;
  if (typeof text !== "string") return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed as TaskPayload;
  } catch {
    return { message: text };
  }
  return null;
}

function TaskStatusApp() {
  const appRef = useRef<any>(null);
  const [payload, setPayload] = useState<TaskPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const refreshStatus = useCallback(async (reportId: string) => {
    const app = appRef.current;
    if (!app?.callServerTool) return;
    setRefreshing(true);
    try {
      const res = await app.callServerTool({
        name: "get_report_status",
        arguments: { reportId },
      });
      const parsed = parsePayload(res);
      if (parsed) {
        setPayload((prev) => ({ ...prev, ...parsed }));
      }
    } catch (err: any) {
      setError(err?.message || "Failed to refresh task status.");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const ExtApps = getExtApps();
    if (!ExtApps?.App) {
      setError("Widget runtime unavailable.");
      setLoading(false);
      return;
    }

    const app = new ExtApps.App({ name: "TaskStatus", version: "1.0.0" }, {}, { autoResize: true });
    appRef.current = app;

    const applyHostContext = (ctx: any) => {
      document.documentElement.classList.toggle("dark", ctx?.theme === "dark");
      if (ctx?.styles?.variables && ExtApps.applyHostStyleVariables) {
        ExtApps.applyHostStyleVariables(ctx.styles.variables);
      }
    };

    app.ontoolresult = (result: any) => {
      setLoading(false);
      if (result?.isError) {
        const msg = result?.content?.find((c: any) => c?.type === "text")?.text;
        setError(typeof msg === "string" ? msg : "Tool returned an error.");
        return;
      }
      const parsed = parsePayload(result);
      if (!parsed) {
        setError("Could not read task status from tool result.");
        return;
      }
      setError(null);
      setPayload(parsed);
    };

    app.onhostcontextchanged = applyHostContext;
    app.connect().then(() => applyHostContext(app.getHostContext?.())).catch((e: any) => {
      setLoading(false);
      setError(e?.message || "Failed to connect to host.");
    });
  }, []);

  const reportId = payload?.reportId ?? payload?.taskId ?? payload?.task?.taskId;
  const status = payload?.status ?? payload?.task?.status ?? "working";

  useEffect(() => {
    if (!reportId || TERMINAL_STATUSES.has(status)) return;
    const timer = setInterval(() => {
      void refreshStatus(reportId);
    }, 2500);
    return () => clearInterval(timer);
  }, [reportId, status, refreshStatus]);

  if (loading) return <div className="loading">Starting sales report task…</div>;
  if (error) return <div className="error-box" role="alert">{error}</div>;

  const ordersRead = payload?.progressOrdersRead ?? payload?.report?.ordersRead ?? 0;
  const pagesRead = payload?.progressPagesRead ?? payload?.report?.pagesRead ?? 0;
  const report = payload?.report ?? null;
  const isDone = status === "completed";
  const isStopped = status === "cancelled" || status === "failed" || status === "refused";
  const progressPct = isDone ? 100 : isStopped ? 100 : Math.min(90, 15 + pagesRead * 20);

  return (
    <div className="panel">
      <div className="header">
        <div>
          <h1>Sales Report Task {reportId ?? ""}</h1>
          <div className="meta">
            {payload?.orgId ? `Company ${payload.orgId}` : "Stockroom"}
            {payload?.fromDate && payload?.toDate
              ? ` · ${payload.fromDate} to ${payload.toDate}`
              : payload?.year
                ? ` · ${payload.year}`
                : ""}
          </div>
        </div>
        <div className="actions">
          <span className={`badge ${status}`}>{status.replace(/_/g, " ")}</span>
          {reportId && !TERMINAL_STATUSES.has(status) && (
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void refreshStatus(reportId)}
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </button>
          )}
        </div>
      </div>

      <div className="section">
        <div>
          {payload?.summary ||
            payload?.message ||
            payload?.task?.statusMessage ||
            `Step: ${payload?.currentStep ?? status}`}
        </div>
        <div className="meta" style={{ marginTop: 4 }}>
          Step: {payload?.currentStep ?? status} · {ordersRead} order(s) read · {pagesRead} page(s)
        </div>
        <div className="progress-bar" role="progressbar" aria-valuenow={progressPct} aria-valuemin={0} aria-valuemax={100}>
          <div
            className={`progress-fill ${isDone ? "done" : isStopped ? "stopped" : ""}`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      {status === "input_required" && (
        <div className="section">
          <div className="notice">
            Confirmation required: this report covers more than one year of orders. Confirm in your client to continue or cancel the task.
          </div>
        </div>
      )}

      {(payload?.refusalReason || payload?.errorMessage) && (
        <div className="section">
          <div className="notice error">
            {payload.refusalReason || payload.errorMessage}
          </div>
        </div>
      )}

      {report && (
        <>
          <div className="section">
            <div className="kpis">
              <div className="kpi">
                <div className="kpi-label">Orders</div>
                <div className="kpi-value">{report.totals.orderCount}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Units Sold</div>
                <div className="kpi-value">{report.totals.unitsSold}</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">Total Revenue</div>
                <div className="kpi-value">{report.totals.totalRevenuePkr} PKR</div>
              </div>
            </div>
          </div>

          {report.monthly.length > 0 && (
            <div className="section">
              <h2>Monthly Breakdown</h2>
              <table>
                <thead>
                  <tr>
                    <th>Month</th>
                    <th className="num">Orders</th>
                    <th className="num">Units</th>
                    <th className="num">Revenue (PKR)</th>
                  </tr>
                </thead>
                <tbody>
                  {report.monthly.map((m) => (
                    <tr key={m.month}>
                      <td>{m.month}</td>
                      <td className="num">{m.orderCount}</td>
                      <td className="num">{m.unitsSold}</td>
                      <td className="num">{m.revenuePkr}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {report.topProducts.length > 0 && (
            <div className="section">
              <h2>Top Products</h2>
              <table>
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>SKU</th>
                    <th className="num">Units</th>
                    <th className="num">Revenue (PKR)</th>
                  </tr>
                </thead>
                <tbody>
                  {report.topProducts.slice(0, 5).map((p) => (
                    <tr key={p.sku}>
                      <td>{p.productName}</td>
                      <td>{p.sku}</td>
                      <td className="num">{p.unitsSold}</td>
                      <td className="num">{p.revenuePkr}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatusApp />);
