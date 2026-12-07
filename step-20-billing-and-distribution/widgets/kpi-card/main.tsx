import React from "react";
import { createRoot } from "react-dom/client";
import { KpiGrid, NoticeBanner, WidgetShell, type KpiItem } from "../shared/components.js";
import { useMcpApp } from "../shared/runtime.js";

type KpiPayload = {
  orgId?: string;
  currency?: string;
  periodLabel?: string;
  totals?: {
    orderCount: number;
    unitsSold: number;
    totalRevenuePkr: string;
    averageOrderValuePkr: string;
  };
  target?: {
    salesThresholdPkr: number;
    attainmentPercent: number;
    met: boolean;
  } | null;
  draft?: {
    hasDraft: boolean;
    itemCount: number;
    totalUnits: number;
    customerRef?: string | null;
    expiresAt?: string | null;
  } | null;
  recentActivity?: {
    latestOrderRef?: string | null;
    latestOrderDate?: string | null;
  } | null;
};

function KpiCardApp() {
  const { payload, error, loading, ready, sendMessage } = useMcpApp<KpiPayload>({
    name: "KpiCard",
  });

  const currency = payload?.currency ?? "PKR";
  const totals = payload?.totals;
  const target = payload?.target;
  const draft = payload?.draft;

  const items: KpiItem[] = [
    {
      label: `Revenue (${currency})`,
      value: totals?.totalRevenuePkr ?? "0.00",
      hint: payload?.periodLabel ?? "All recorded orders",
    },
    {
      label: "Orders",
      value: totals?.orderCount ?? 0,
      hint: `${totals?.unitsSold ?? 0} units sold`,
    },
    {
      label: `Avg Order (${currency})`,
      value: totals?.averageOrderValuePkr ?? "0.00",
      hint: "Excludes cancelled orders",
    },
  ];

  if (target) {
    items.push({
      label: "Target Attainment",
      value: `${target.attainmentPercent}%`,
      hint: `Target: ${target.salesThresholdPkr.toLocaleString()} ${currency}`,
      tone: target.met ? "good" : "warn",
    });
  }

  if (draft) {
    items.push({
      label: "Active Draft (DO)",
      value: draft.hasDraft ? `${draft.itemCount} line(s)` : "Empty",
      hint: draft.hasDraft
        ? `${draft.totalUnits} unit(s)${draft.customerRef ? ` · ${draft.customerRef}` : ""}`
        : "No open draft order",
    });
  }

  return (
    <WidgetShell
      title="Sales KPI Snapshot"
      subtitle={payload?.periodLabel ?? "Live Neon + KV + Durable Object"}
      orgId={payload?.orgId}
      loading={loading}
      loadingText="Loading sales KPIs…"
      error={error}
      actions={
        ready && (
          <>
            <button
              type="button"
              onClick={() => void sendMessage("Chart our monthly sales revenue trend.")}
            >
              Chart Trend
            </button>
            <button
              type="button"
              onClick={() => void sendMessage("Show me our recent orders in a table.")}
            >
              View Orders
            </button>
          </>
        )
      }
      footer={
        payload?.recentActivity?.latestOrderRef
          ? `Latest order: ${payload.recentActivity.latestOrderRef} (${payload.recentActivity.latestOrderDate ?? ""})`
          : "Live tenant-scoped snapshot."
      }
    >
      <div className="section">
        <KpiGrid items={items} ariaLabel="Sales KPIs" />
      </div>
      {target && (
        <div className="section">
          <NoticeBanner tone={target.met ? "ok" : "warn"}>
            {target.met
              ? `Sales target of ${target.salesThresholdPkr.toLocaleString()} ${currency} met (${target.attainmentPercent}%).`
              : `Currently at ${target.attainmentPercent}% of the ${target.salesThresholdPkr.toLocaleString()} ${currency} sales target.`}
          </NoticeBanner>
        </div>
      )}
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(<KpiCardApp />);
