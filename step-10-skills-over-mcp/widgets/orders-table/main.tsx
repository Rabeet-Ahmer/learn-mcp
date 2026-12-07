import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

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

function getExtApps() {
  return (globalThis as any).ExtApps;
}

function parseToolResult(result: any): OrdersPayload | null {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as OrdersPayload;
  }
  const text = result.content?.find((c: any) => c?.type === "text")?.text;
  if (typeof text !== "string") return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") return parsed as OrdersPayload;
  } catch {
    // text might be a summary; no structured data
  }
  return null;
}

function statusClass(status: string): string {
  const s = String(status || "").toLowerCase();
  return ["pending", "confirmed", "shipped", "delivered", "cancelled"].includes(s) ? s : "";
}

function OrdersTableApp() {
  const [payload, setPayload] = useState<OrdersPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const ExtApps = getExtApps();
    if (!ExtApps?.App) {
      setError("Widget runtime unavailable.");
      setLoading(false);
      return;
    }
    const app = new ExtApps.App({ name: "OrdersTable", version: "1.0.0" }, {}, { autoResize: true });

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
      const parsed = parseToolResult(result);
      if (!parsed) {
        setError("Could not read orders data from tool result.");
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

  if (loading) return <div className="loading">Loading orders…</div>;
  if (error) return <div className="error" role="alert">{error}</div>;

  const orders = Array.isArray(payload?.orders) ? payload!.orders : [];
  return (
    <div className="panel">
      <div className="header">
        <h1>Orders</h1>
        <div className="meta">
          {payload?.orgId ? `Company ${payload.orgId}` : "Company"} · {payload?.count ?? orders.length} shown
          {payload?.hasMore ? " · more available" : ""}
        </div>
      </div>
      {orders.length === 0 ? (
        <div className="empty">No matching orders found.</div>
      ) : (
        <div className="table-wrap">
          <table aria-label="Orders table">
            <thead>
              <tr>
                <th>Order</th>
                <th>Date</th>
                <th>Customer</th>
                <th>Status</th>
                <th>Items</th>
                <th className="num">Total (PKR)</th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr key={o.orderId}>
                  <td><strong>{o.orderRef}</strong></td>
                  <td>{o.orderDate}</td>
                  <td>
                    <div>{o.customerName}</div>
                    <div className="items">{o.customerCity}</div>
                  </td>
                  <td><span className={`status ${statusClass(o.status)}`}>{o.status}</span></td>
                  <td>
                    <div>{o.lineCount} line{o.lineCount === 1 ? "" : "s"}</div>
                    <div className="items">{(o.items || []).map((i) => `${i.sku}×${i.quantity}`).join(", ")}</div>
                  </td>
                  <td className="num">{o.orderTotalPkr}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="footer">
        {payload?.hasMore ? "Showing a page of results. Ask for the next page to load more." : "End of results."}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTableApp />);
