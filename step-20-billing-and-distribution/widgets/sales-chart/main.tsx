import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { BarChart, KpiGrid, WidgetShell } from "../shared/components.js";
import { defaultParseToolResult, useMcpApp } from "../shared/runtime.js";

type GroupBy = "month" | "product" | "customer";

type SummaryPayload = {
  orgId?: string;
  groupBy?: GroupBy;
  includeCancelled?: boolean;
  totals?: { orderCount?: number; unitsSold?: number; totalRevenuePkr?: string };
  rowCount?: number;
  rows?: Array<Record<string, unknown>>;
};

function groupLabel(row: Record<string, unknown>, groupBy?: string): string {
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
  const { payload, setPayload, toolInput, error, setError, loading, ready, callServerTool } =
    useMcpApp<SummaryPayload>({ name: "SalesChart" });
  const [switching, setSwitching] = useState<GroupBy | null>(null);

  const currentGroup: GroupBy = payload?.groupBy ?? "month";
  const rows = Array.isArray(payload?.rows) ? payload.rows : [];
  const totals = payload?.totals;

  async function switchGroup(groupBy: GroupBy) {
    if (groupBy === currentGroup || switching) return;
    setSwitching(groupBy);
    try {
      const args = { ...(toolInput ?? {}), groupBy };
      const res = await callServerTool("get_sales_summary", args);
      const parsed = defaultParseToolResult<SummaryPayload>(res);
      if (parsed) setPayload(parsed);
    } catch (err: any) {
      setError(err?.message || "Failed to switch chart grouping.");
    } finally {
      setSwitching(null);
    }
  }

  return (
    <WidgetShell
      title="Sales Breakdown"
      subtitle={`Grouped by ${currentGroup}${payload?.includeCancelled ? " · includes cancelled" : ""}`}
      orgId={payload?.orgId}
      loading={loading}
      loadingText="Loading sales summary…"
      error={error}
      actions={
        ready && (
          <>
            {(["month", "product", "customer"] as const).map((dim) => (
              <button
                key={dim}
                type="button"
                className={currentGroup === dim ? "active-tab" : undefined}
                disabled={switching !== null}
                onClick={() => void switchGroup(dim)}
              >
                {switching === dim ? "…" : `By ${dim}`}
              </button>
            ))}
          </>
        )
      }
    >
      <div className="section">
        <KpiGrid
          ariaLabel="Sales totals"
          items={[
            { label: "Orders", value: totals?.orderCount ?? 0 },
            { label: "Units sold", value: totals?.unitsSold ?? 0 },
            { label: "Revenue (PKR)", value: totals?.totalRevenuePkr ?? "0.00" },
          ]}
        />
      </div>
      <BarChart
        ariaLabel={`Sales revenue by ${currentGroup}`}
        emptyMessage="No matching sales rows found."
        rows={rows.map((row) => {
          const rev = revenueValue(row);
          return {
            label: groupLabel(row, currentGroup),
            value: rev,
            formattedValue: `${formatPkr(rev)} PKR`,
          };
        })}
      />
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChartApp />);
