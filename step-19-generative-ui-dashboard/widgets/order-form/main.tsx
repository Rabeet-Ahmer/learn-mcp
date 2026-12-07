import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { NoticeBanner, WidgetShell } from "../shared/components.js";
import { useMcpApp } from "../shared/runtime.js";

type Item = { sku: string; quantity: number };
type ResultState = { kind: "ok" | "error"; text: string } | null;

type OrderFormPayload = {
  orgId?: string;
  hasDraft?: boolean;
  draft?: {
    customerId?: string | null;
    customerEmail?: string | null;
    orderRef?: string | null;
    orderDate?: string | null;
    status?: "pending" | "confirmed";
    items?: Item[];
    expiresAt?: string;
  } | null;
};

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function parseCreateResult(result: any): { isError: boolean; text: string } {
  const text = result?.content?.find((c: any) => c?.type === "text")?.text;
  return {
    isError: Boolean(result?.isError),
    text: typeof text === "string" ? text : JSON.stringify(result?.structuredContent ?? result ?? {}, null, 2),
  };
}

function OrderFormApp() {
  const { payload, error, loading, ready, callServerTool } = useMcpApp<OrderFormPayload>({
    name: "OrderForm",
  });

  const [customerId, setCustomerId] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [orderRef, setOrderRef] = useState("");
  const [orderDate, setOrderDate] = useState(todayUtc());
  const [status, setStatus] = useState<"pending" | "confirmed">("pending");
  const [items, setItems] = useState<Item[]>([{ sku: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResultState>(null);

  useEffect(() => {
    const draft = payload?.draft;
    if (!draft) return;
    if (draft.customerId) setCustomerId(draft.customerId);
    if (draft.customerEmail) setCustomerEmail(draft.customerEmail);
    if (draft.orderRef) setOrderRef(draft.orderRef);
    if (draft.orderDate) setOrderDate(draft.orderDate);
    if (draft.status === "pending" || draft.status === "confirmed") setStatus(draft.status);
    if (Array.isArray(draft.items) && draft.items.length > 0) {
      setItems(draft.items.map((it) => ({ sku: it.sku, quantity: it.quantity })));
    }
  }, [payload]);

  function updateItem(index: number, patch: Partial<Item>) {
    setItems((prev) => prev.map((it, i) => (i === index ? { ...it, ...patch } : it)));
  }

  function addItem() {
    setItems((prev) => (prev.length >= 25 ? prev : [...prev, { sku: "", quantity: 1 }]));
  }

  function removeItem(index: number) {
    setItems((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== index)));
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setResult(null);

    const cleanItems = items
      .map((it) => ({ sku: it.sku.trim(), quantity: Number(it.quantity) }))
      .filter((it) => it.sku.length > 0);
    if (cleanItems.length === 0) {
      setResult({ kind: "error", text: "Add at least one line item with a SKU." });
      return;
    }
    if (!customerId.trim() && !customerEmail.trim()) {
      setResult({ kind: "error", text: "Provide a customer ID or customer email." });
      return;
    }

    const args: Record<string, unknown> = {
      status,
      orderDate,
      items: cleanItems,
    };
    if (customerId.trim()) args.customerId = customerId.trim();
    if (customerEmail.trim()) args.customerEmail = customerEmail.trim();
    if (orderRef.trim()) args.orderRef = orderRef.trim();

    setBusy(true);
    try {
      const toolResult = await callServerTool("create_order", args);
      const parsed = parseCreateResult(toolResult);
      setResult({ kind: parsed.isError ? "error" : "ok", text: parsed.text });
    } catch (err: any) {
      setResult({ kind: "error", text: err?.message || "Failed to create order." });
    } finally {
      setBusy(false);
    }
  }

  const hasDraft = Boolean(payload?.hasDraft && payload?.draft);

  return (
    <WidgetShell
      title={hasDraft ? "Review & Submit Draft Order" : "Create Order"}
      subtitle="Catalog prices are applied server-side"
      orgId={payload?.orgId}
      loading={loading}
      loadingText="Loading order form…"
      error={error}
    >
      {hasDraft && (
        <div className="section">
          <NoticeBanner tone="info">
            Loaded your active draft from Durable Object storage
            {payload?.draft?.expiresAt ? ` (expires ${payload.draft.expiresAt})` : ""}. Edit or submit below.
          </NoticeBanner>
        </div>
      )}
      <form onSubmit={onSubmit}>
        <div className="grid">
          <label>
            Customer ID
            <input value={customerId} onChange={(e) => setCustomerId(e.target.value)} placeholder="cust_..." autoComplete="off" />
          </label>
          <label>
            Customer email
            <input value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)} placeholder="orders@example.com" autoComplete="off" />
          </label>
          <label>
            Order ref (optional)
            <input value={orderRef} onChange={(e) => setOrderRef(e.target.value)} placeholder="ORD-2026-..." autoComplete="off" />
          </label>
          <label>
            Order date
            <input type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} required />
          </label>
          <label>
            Status
            <select value={status} onChange={(e) => setStatus(e.target.value as "pending" | "confirmed")}>
              <option value="pending">pending</option>
              <option value="confirmed">confirmed</option>
            </select>
          </label>
        </div>

        <div className="items">
          <div className="items-head">
            <span>Line items</span>
            <button type="button" onClick={addItem} disabled={items.length >= 25}>
              Add item
            </button>
          </div>
          {items.map((item, index) => (
            <div className="item-row" key={index}>
              <label>
                SKU
                <input value={item.sku} onChange={(e) => updateItem(index, { sku: e.target.value })} placeholder="COLD-BOX-60" autoComplete="off" />
              </label>
              <label>
                Quantity
                <input type="number" min={1} max={10000} value={item.quantity} onChange={(e) => updateItem(index, { quantity: Number(e.target.value) })} />
              </label>
              <button type="button" className="danger" onClick={() => removeItem(index)} disabled={items.length <= 1} aria-label={`Remove item ${index + 1}`}>
                Remove
              </button>
            </div>
          ))}
        </div>

        {result && <NoticeBanner tone={result.kind === "error" ? "error" : "ok"}>{result.text}</NoticeBanner>}

        <div className="actions">
          <button type="submit" className="primary" disabled={busy || !ready}>
            {busy ? "Creating..." : "Create order"}
          </button>
          {!ready && <span className="meta">Connecting to host…</span>}
        </div>
      </form>
    </WidgetShell>
  );
}

createRoot(document.getElementById("root")!).render(<OrderFormApp />);
