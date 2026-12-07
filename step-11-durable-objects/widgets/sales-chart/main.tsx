import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

type SummaryPayload = {
  orgId?: string;
  groupBy?: "month" | "product" | "customer";
  includeCancelled?: boolean;
  totals?: { orderCount?: number; unitsSold?: number; totalRevenuePkr?: string };
  rowCount?: number;
  rows?: Array<Record<string, unknown>>;
};

function getExtApps() { return (globalThis as any).ExtApps; }

function parseToolResult(result: any): SummaryPayload | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as SummaryPayload;
  }
  const text = result.content?.find((c: any) => c?.type === "text")?.text;
  if (typeof text !== "string") return null;
  try { return JSON.parse(text); } catch { return null; }
}

function groupLabel(row: Record<string, unknown>, groupBy?: string): string {
  // The tool normalizes each row to `label`; fall back to raw SQL columns so the
  // widget still works if it is pointed at an older server build.
  if (typeof row.label === "string" && row.label) return row.label;
  if (groupBy === "month") return String(row.month ?? row.period ?? "Unknown");
  if (groupBy === "product") {
    const name = String(row.product_name ?? row.productName ?? "");
    const sku = String(row.sku ?? "");
    return name ? `${name}${sku ? ` (${sku})` : ""}` : sku || "Unknown product";
  }
  if (groupBy === "customer") {
    const name = String(row.customer_name ?? row.customerName ?? "");
    const city = String(row.city ?? "");
    return name ? `${name}${city ? `, ${city}` : ""}` : "Unknown customer";
  }
  return String(row.period ?? row.product_name ?? row.customer_name ?? row.sku ?? "Group");
}

function revenueValue(row: Record<string, unknown>): number {
  const raw =
    row.revenuePkr ??
    row.revenue_pkr ??
    row.total_spend_pkr ??
    row.total_revenue_pkr ??
    row.totalRevenuePkr ??
    row.revenue ??
    0;
  const n = Number(String(raw).replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function formatPkr(n: number): string {
  return n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function SalesChartApp() {
  const [payload, setPayload] = useState<SummaryPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const ExtApps = getExtApps();
    if (!ExtApps?.App) { setError("Widget runtime unavailable."); setLoading(false); return; }
    const app = new ExtApps.App({ name: "SalesChart", version: "1.0.0" }, {}, { autoResize: true });
    const applyHostContext = (ctx: any) => {
      document.documentElement.classList.toggle("dark", ctx?.theme === "dark");
      if (ctx?.styles?.variables && ExtApps.applyHostStyleVariables) ExtApps.applyHostStyleVariables(ctx.styles.variables);
    };
    app.ontoolresult = (result: any) => {
      setLoading(false);
      if (result?.isError) {
        const msg = result?.content?.find((c: any) => c?.type === "text")?.text;
        setError(typeof msg === "string" ? msg : "Tool returned an error.");
        return;
      }
      const parsed = parseToolResult(result);
      if (!parsed) { setError("Could not read sales summary data."); return; }
      setError(null);
      setPayload(parsed);
    };
    app.onhostcontextchanged = applyHostContext;
    app.connect().then(() => applyHostContext(app.getHostContext?.())).catch((e: any) => {
      setLoading(false); setError(e?.message || "Failed to connect to host.");
    });
  }, []);

  if (loading) return <div className="loading">Loading sales summary…</div>;
  if (error) return <div className="error" role="alert">{error}</div>;

  const rows = Array.isArray(payload?.rows) ? payload!.rows : [];
  const max = Math.max(1, ...rows.map((r) => revenueValue(r)));
  const totals = payload?.totals;

  return (
    <div className="panel">
      <div className="header">
        <h1>Sales summary</h1>
        <div className="meta">
          {payload?.orgId ? `Company ${payload.orgId}` : "Company"} · grouped by {payload?.groupBy ?? "group"}
          {payload?.includeCancelled ? " · includes cancelled" : ""}
        </div>
      </div>
      <div className="totals" aria-label="Sales totals">
        <div className="total"><div className="label">Orders</div><div className="value">{totals?.orderCount ?? 0}</div></div>
        <div className="total"><div className="label">Units sold</div><div className="value">{totals?.unitsSold ?? 0}</div></div>
        <div className="total"><div className="label">Revenue (PKR)</div><div className="value">{totals?.totalRevenuePkr ?? "0.00"}</div></div>
      </div>
      {rows.length === 0 ? (
        <div className="empty">No matching sales rows found.</div>
      ) : (
        <div className="chart" role="img" aria-label={`Sales revenue by ${payload?.groupBy ?? "group"}`}>
          {rows.map((row, idx) => {
            const rev = revenueValue(row);
            const width = Math.max(2, (rev / max) * 100);
            const label = groupLabel(row, payload?.groupBy);
            return (
              <div className="row" key={`${label}-${idx}`}>
                <div className="name" title={label}>{label}</div>
                <div className="bar-track"><div className="bar" style={{ width: `${width}%` }} /></div>
                <div className="value">{formatPkr(rev)} PKR</div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChartApp />);
