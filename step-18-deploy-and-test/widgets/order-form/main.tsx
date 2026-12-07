import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

type Item = { sku: string; quantity: number };
type ResultState = { kind: "ok" | "error"; text: string } | null;

function getExtApps() { return (globalThis as any).ExtApps; }

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function parseToolResult(result: any): { isError: boolean; text: string } {
  const text = result?.content?.find((c: any) => c?.type === "text")?.text;
  return {
    isError: Boolean(result?.isError),
    text: typeof text === "string" ? text : JSON.stringify(result?.structuredContent ?? result ?? {}, null, 2),
  };
}

function OrderFormApp() {
  const appRef = useRef<any>(null);
  const [customerId, setCustomerId] = useState("");
  const [customerEmail, setCustomerEmail] = useState("");
  const [orderRef, setOrderRef] = useState("");
  const [orderDate, setOrderDate] = useState(todayUtc());
  const [status, setStatus] = useState<"pending" | "confirmed">("pending");
  const [items, setItems] = useState<Item[]>([{ sku: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResultState>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const ExtApps = getExtApps();
    if (!ExtApps?.App) {
      setResult({ kind: "error", text: "Widget runtime unavailable." });
      return;
    }
    const app = new ExtApps.App({ name: "OrderForm", version: "1.0.0" }, {}, { autoResize: true });
    appRef.current = app;
    const applyHostContext = (ctx: any) => {
      document.documentElement.classList.toggle("dark", ctx?.theme === "dark");
      if (ctx?.styles?.variables && ExtApps.applyHostStyleVariables) ExtApps.applyHostStyleVariables(ctx.styles.variables);
    };
    app.onhostcontextchanged = applyHostContext;
    app.connect().then(() => {
      applyHostContext(app.getHostContext?.());
      setReady(true);
    }).catch((e: any) => {
      setResult({ kind: "error", text: e?.message || "Failed to connect to host." });
    });
  }, []);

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
    const app = appRef.current;
    if (!app) { setResult({ kind: "error", text: "Widget not connected to host." }); return; }

    const cleanItems = items
      .map((it) => ({ sku: it.sku.trim(), quantity: Number(it.quantity) }))
      .filter((it) => it.sku.length > 0);
    if (cleanItems.length === 0) { setResult({ kind: "error", text: "Add at least one line item with a SKU." }); return; }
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
      const toolResult = await app.callServerTool({ name: "create_order", arguments: args });
      const parsed = parseToolResult(toolResult);
      setResult({ kind: parsed.isError ? "error" : "ok", text: parsed.text });
    } catch (err: any) {
      setResult({ kind: "error", text: err?.message || "Failed to create order." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel">
      <div className="header">
        <h1>Create order</h1>
        <div className="meta">Creates an order in the signed-in company through the MCP host. Catalog prices are applied by the server.</div>
      </div>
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
            <button type="button" onClick={addItem} disabled={items.length >= 25}>Add item</button>
          </div>
          {items.map((item, index) => (
            <div className="item-row" key={index}>
              <label>
                SKU
                <input value={item.sku} onChange={(e) => updateItem(index, { sku: e.target.value })} placeholder="GRN-001" autoComplete="off" />
              </label>
              <label>
                Quantity
                <input type="number" min={1} max={10000} value={item.quantity} onChange={(e) => updateItem(index, { quantity: Number(e.target.value) })} />
              </label>
              <button type="button" className="danger" onClick={() => removeItem(index)} disabled={items.length <= 1} aria-label={`Remove item ${index + 1}`}>Remove</button>
            </div>
          ))}
        </div>

        {result && <div className={`msg ${result.kind}`} role={result.kind === "error" ? "alert" : "status"}>{result.text}</div>}

        <div className="actions">
          <button type="submit" className="primary" disabled={busy || !ready}>{busy ? "Creating..." : "Create order"}</button>
          {!ready && <span className="meta">Connecting to host…</span>}
        </div>
      </form>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderFormApp />);
