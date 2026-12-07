import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { DataTable, StatusBadge, WidgetShell, type TableColumn } from "../shared/components.js";
import { defaultParseToolResult, useMcpApp } from "../shared/runtime.js";

type OrderItem = {
  lineNumber: number;
  sku: string;
  productName: string;
  quantity: number;
  unitPricePkr: string;
  lineTotalPkr: string;
};

type OrderRow = {
  orderId: string;
  orderRef: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  customerCity: string;
  lineCount: number;
  orderTotalPkr: string;
  items: OrderItem[];
};

type OrdersPayload = {
  orgId?: string;
  count?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
  orders?: OrderRow[];
};

const columns: Array<TableColumn<OrderRow>> = [
  { key: "order", header: "Order", render: (o) => <strong>{o.orderRef}</strong> },
  { key: "date", header: "Date", render: (o) => o.orderDate },
  {
    key: "customer",
    header: "Customer",
    render: (o) => (
      <>
        <div>{o.customerName}</div>
        <div className="subline">{o.customerCity}</div>
      </>
    ),
  },
  { key: "status", header: "Status", render: (o) => <StatusBadge status={o.status} /> },
  {
    key: "items",
    header: "Items",
    render: (o) => (
      <>
        <div>
          {o.lineCount} line{o.lineCount === 1 ? "" : "s"}
        </div>
        <div className="subline">
          {(o.items || []).map((i) => `${i.sku}×${i.quantity}`).join(", ")}
        </div>
      </>
    ),
  },
  { key: "total", header: "Total (PKR)", align: "right", render: (o) => o.orderTotalPkr },
];

function OrdersTableApp() {
  const { payload, setPayload, toolInput, error, setError, loading, ready, callServerTool } =
    useMcpApp<OrdersPayload>({ name: "OrdersTable" });
  const [paging, setPaging] = useState(false);

  const orders = Array.isArray(payload?.orders) ? payload.orders : [];

  async function loadNextPage() {
    if (!payload?.nextCursor) return;
    setPaging(true);
    try {
      const nextArgs = { ...(toolInput ?? {}), cursor: payload.nextCursor };
      const res = await callServerTool("list_orders", nextArgs);
      const parsed = defaultParseToolResult<OrdersPayload>(res);
      if (parsed) {
        setPayload(parsed);
      }
    } catch (err: any) {
      setError(err?.message || "Failed to load next page.");
    } finally {
      setPaging(false);
    }
  }

  return (
    <WidgetShell
      title="Orders"
      subtitle={`${payload?.count ?? orders.length} shown${payload?.hasMore ? " · more available" : ""}`}
      orgId={payload?.orgId}
      loading={loading}
      loadingText="Loading orders…"
      error={error}
      footer={
        <>
          <span>{payload?.hasMore ? "More orders available." : "End of results."}</span>
          {ready && payload?.hasMore && payload?.nextCursor && (
            <button type="button" disabled={paging} onClick={() => void loadNextPage()}>
              {paging ? "Loading…" : "Next page"}
            </button>
          )}
        </>
      }
    >
      <DataTable
        columns={columns}
        rows={orders}
        rowKey={(o) => o.orderId}
        ariaLabel="Orders table"
        emptyMessage="No matching orders found."
      />
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTableApp />);
