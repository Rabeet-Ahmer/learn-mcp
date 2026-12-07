import { useCallback, useEffect, useRef, useState } from "react";

export interface McpAppHookOptions<TPayload> {
  name: string;
  version?: string;
  parse?: (result: unknown) => TPayload | null;
}

export interface McpAppState<TPayload> {
  payload: TPayload | null;
  setPayload: React.Dispatch<React.SetStateAction<TPayload | null>>;
  toolInput: Record<string, unknown> | null;
  error: string | null;
  setError: React.Dispatch<React.SetStateAction<string | null>>;
  loading: boolean;
  ready: boolean;
  callServerTool: (name: string, args?: Record<string, unknown>) => Promise<any>;
  sendMessage: (text: string) => Promise<void>;
  updateModelContext: (text: string) => Promise<void>;
  openLink: (url: string) => Promise<void>;
}

function getExtApps(): any {
  return (globalThis as Record<string, unknown>).ExtApps;
}

export function defaultParseToolResult<TPayload>(result: unknown): TPayload | null {
  if (!result || typeof result !== "object") return null;
  const res = result as Record<string, unknown>;
  if (res.structuredContent && typeof res.structuredContent === "object") {
    return res.structuredContent as TPayload;
  }
  const content = Array.isArray(res.content) ? res.content : [];
  const textPart = content.find(
    (item): item is { type: string; text: string } =>
      Boolean(item && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string"),
  );
  if (!textPart) return null;
  try {
    const parsed = JSON.parse(textPart.text);
    if (parsed && typeof parsed === "object") return parsed as TPayload;
  } catch {
    // Plain text summary without structured JSON
  }
  return null;
}

function applySafeAreaInsets(ctx: any): void {
  const insets = ctx?.safeAreaInsets;
  if (!insets || typeof insets !== "object") return;
  const root = document.documentElement;
  if (typeof insets.top === "number") root.style.setProperty("--safe-top", `${Math.max(12, insets.top)}px`);
  if (typeof insets.right === "number") root.style.setProperty("--safe-right", `${Math.max(12, insets.right)}px`);
  if (typeof insets.bottom === "number") root.style.setProperty("--safe-bottom", `${Math.max(12, insets.bottom)}px`);
  if (typeof insets.left === "number") root.style.setProperty("--safe-left", `${Math.max(12, insets.left)}px`);
}

export function useMcpApp<TPayload>({
  name,
  version = "1.0.0",
  parse = defaultParseToolResult,
}: McpAppHookOptions<TPayload>): McpAppState<TPayload> {
  const appRef = useRef<any>(null);
  const parseRef = useRef(parse);
  parseRef.current = parse;

  const [payload, setPayload] = useState<TPayload | null>(null);
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const ExtApps = getExtApps();
    if (!ExtApps?.App) {
      setError("Widget runtime unavailable.");
      setLoading(false);
      return;
    }

    const app = new ExtApps.App({ name, version }, {}, { autoResize: true });
    appRef.current = app;

    const applyHostContext = (ctx: any) => {
      document.documentElement.classList.toggle("dark", ctx?.theme === "dark");
      if (ctx?.styles?.variables && ExtApps.applyHostStyleVariables) {
        ExtApps.applyHostStyleVariables(ctx.styles.variables);
      }
      applySafeAreaInsets(ctx);
    };

    app.ontoolinput = (input: any) => {
      if (input && typeof input === "object") {
        const args = input.arguments && typeof input.arguments === "object" ? input.arguments : input;
        setToolInput(args as Record<string, unknown>);
      }
    };

    app.ontoolresult = (result: any) => {
      setLoading(false);
      if (result?.isError) {
        const msg = result?.content?.find((c: any) => c?.type === "text")?.text;
        setError(typeof msg === "string" ? msg : "Tool returned an error.");
        return;
      }
      const parsed = parseRef.current(result);
      if (!parsed) {
        setError("Could not read structured data from tool result.");
        return;
      }
      setError(null);
      setPayload(parsed);
    };

    app.onhostcontextchanged = applyHostContext;
    app
      .connect()
      .then(() => {
        applyHostContext(app.getHostContext?.());
        setReady(true);
      })
      .catch((e: any) => {
        setLoading(false);
        setError(e?.message || "Failed to connect to host.");
      });
  }, [name, version]);

  const callServerTool = useCallback(async (toolName: string, args: Record<string, unknown> = {}) => {
    const app = appRef.current;
    if (!app?.callServerTool) {
      throw new Error("Widget host does not support callServerTool.");
    }
    return app.callServerTool({ name: toolName, arguments: args });
  }, []);

  const sendMessage = useCallback(async (text: string) => {
    const app = appRef.current;
    if (!app?.sendMessage) return;
    await app.sendMessage({
      role: "user",
      content: [{ type: "text", text }],
    });
  }, []);

  const updateModelContext = useCallback(async (text: string) => {
    const app = appRef.current;
    if (!app?.updateModelContext) return;
    await app.updateModelContext({
      content: [{ type: "text", text }],
    });
  }, []);

  const openLink = useCallback(async (url: string) => {
    const app = appRef.current;
    if (app?.openLink) {
      await app.openLink({ url });
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }, []);

  return {
    payload,
    setPayload,
    toolInput,
    error,
    setError,
    loading,
    ready,
    callServerTool,
    sendMessage,
    updateModelContext,
    openLink,
  };
}
