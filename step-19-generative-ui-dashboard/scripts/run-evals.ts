import fs from "node:fs";
import path from "node:path";

export interface ToolEvalCase {
  id: string;
  role: "sales_manager" | "sales_staff";
  prompt: string;
  expectedTool: string;
  expectedArguments: Record<string, unknown>;
  expectedWidget: string | null;
  notes?: string;
}

interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface McpToolUseBlock {
  type: "mcp_tool_use" | "tool_use";
  name: string;
  input?: Record<string, unknown>;
}

interface AnthropicResponse {
  content?: Array<McpToolUseBlock | { type: string; text?: string }>;
  error?: { message?: string };
}

interface OpenAiCompatResponse {
  choices?: Array<{
    message?: {
      tool_calls?: Array<{
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  error?: { message?: string };
}

interface EvalRowResult {
  id: string;
  role: string;
  expectedTool: string;
  actualTool: string;
  argsOk: boolean;
  expectedWidget: string;
  passed: boolean;
  note: string;
}

function loadDevVars(rootDir: string): Record<string, string> {
  const file = path.join(rootDir, ".dev.vars");
  if (!fs.existsSync(file)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    result[key] = val;
  }
  return result;
}

function isConfigured(value: string | undefined): value is string {
  return Boolean(
    value &&
      !value.startsWith("replace-with-") &&
      !value.includes("your-subdomain") &&
      !value.includes("example"),
  );
}

function normalizeToolArgValue(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return Number(trimmed);
    }
    if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return value;
      }
    }
  }
  return value;
}

function valueMatches(expected: unknown, rawActual: unknown): boolean {
  const actual = normalizeToolArgValue(rawActual);
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length < expected.length) return false;
    return expected.every((expItem, i) => valueMatches(expItem, actual[i]));
  }
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    const actualRec = actual as Record<string, unknown>;
    return Object.entries(expected as Record<string, unknown>).every(([k, v]) =>
      valueMatches(v, actualRec[k]),
    );
  }
  return actual === expected;
}

function argsMatch(
  expected: Record<string, unknown>,
  actual: Record<string, unknown> | undefined,
): boolean {
  const entries = Object.entries(expected);
  if (entries.length === 0) return true;
  if (!actual) return false;
  return entries.every(([key, val]) => valueMatches(val, actual[key]));
}

async function fetchMcpTools(mcpServerUrl: string, mcpAccessToken?: string): Promise<McpToolDef[]> {
  const response = await fetch(mcpServerUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(mcpAccessToken ? { Authorization: `Bearer ${mcpAccessToken}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    }),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch tools/list from ${mcpServerUrl}: HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type") ?? "";
  let json: { result?: { tools?: McpToolDef[] }; error?: { message?: string } };
  if (contentType.includes("text/event-stream")) {
    const raw = await response.text();
    const dataLine = raw.split(/\r?\n/).find((line) => line.startsWith("data: "));
    if (!dataLine) {
      throw new Error(`Expected SSE data event from ${mcpServerUrl}`);
    }
    json = JSON.parse(dataLine.slice("data: ".length));
  } else {
    json = (await response.json()) as typeof json;
  }

  if (json.error) {
    throw new Error(`MCP tools/list error: ${json.error.message ?? "unknown"}`);
  }
  return json.result?.tools ?? [];
}

async function runAnthropicEval(
  item: ToolEvalCase,
  config: { apiKey: string; model: string; mcpServerUrl: string; mcpAccessToken?: string },
): Promise<EvalRowResult> {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": config.apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "mcp-client-2025-11-20",
    },
    body: JSON.stringify({
      model: config.model,
      max_tokens: 512,
      system:
        `You are a Stockroom assistant helping a ${item.role.replace("_", " ")}. ` +
        "Call the single most appropriate Stockroom MCP tool for the user's request.",
      messages: [{ role: "user", content: item.prompt }],
      mcp_servers: [
        {
          type: "url",
          url: config.mcpServerUrl,
          name: "stockroom",
          ...(config.mcpAccessToken ? { authorization_token: config.mcpAccessToken } : {}),
        },
      ],
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Anthropic API ${response.status}: ${errText.slice(0, 200)}`);
  }

  const data = (await response.json()) as AnthropicResponse;
  const toolBlock = (data.content ?? []).find(
    (block): block is McpToolUseBlock =>
      block.type === "mcp_tool_use" || block.type === "tool_use",
  );

  const actualTool = toolBlock?.name ?? "(none)";
  const toolOk = actualTool === item.expectedTool;
  const argsOk = toolOk && argsMatch(item.expectedArguments, toolBlock?.input);
  const passed = toolOk && argsOk;

  return {
    id: item.id,
    role: item.role,
    expectedTool: item.expectedTool,
    actualTool,
    argsOk,
    expectedWidget: item.expectedWidget ?? "—",
    passed,
    note: passed
      ? "OK"
      : `Actual args: ${JSON.stringify(toolBlock?.input ?? {})}. ${item.notes ?? "Check tool description."}`,
  };
}

async function runOpenAiCompatEval(
  item: ToolEvalCase,
  tools: McpToolDef[],
  config: { endpointUrl: string; apiKey?: string; model: string },
): Promise<EvalRowResult> {
  const openAiTools = tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema ?? { type: "object", properties: {} },
    },
  }));

  const response = await fetch(config.endpointUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: config.model,
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            `You are a Stockroom assistant helping a ${item.role.replace("_", " ")}. ` +
            "Call the single most appropriate Stockroom tool for the user's request.",
        },
        { role: "user", content: item.prompt },
      ],
      tools: openAiTools,
      tool_choice: "auto",
    }),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Eval LLM API ${response.status}: ${errText.slice(0, 200)}`);
  }

  const data = (await response.json()) as OpenAiCompatResponse;
  const call = data.choices?.[0]?.message?.tool_calls?.[0]?.function;
  const actualTool = call?.name ?? "(none)";
  let parsedArgs: Record<string, unknown> | undefined;
  if (call?.arguments) {
    try {
      parsedArgs = JSON.parse(call.arguments) as Record<string, unknown>;
    } catch {
      parsedArgs = undefined;
    }
  }

  const toolOk = actualTool === item.expectedTool;
  const argsOk = toolOk && argsMatch(item.expectedArguments, parsedArgs);
  const passed = toolOk && argsOk;

  return {
    id: item.id,
    role: item.role,
    expectedTool: item.expectedTool,
    actualTool,
    argsOk,
    expectedWidget: item.expectedWidget ?? "—",
    passed,
    note: passed
      ? "OK"
      : `Actual args: ${JSON.stringify(parsedArgs ?? {})}. ${item.notes ?? "Check tool description."}`,
  };
}

function resolveProvider(
  envMap: Record<string, string | undefined>,
):
  | { kind: "anthropic"; apiKey: string; model: string }
  | { kind: "openai-compat"; label: string; endpointUrl: string; apiKey?: string; model: string }
  | null {
  const anthropicKey = envMap.ANTHROPIC_API_KEY ?? envMap.CLAUDE_API_KEY;
  if (isConfigured(anthropicKey)) {
    return {
      kind: "anthropic",
      apiKey: anthropicKey,
      model: envMap.ANTHROPIC_MODEL ?? "claude-sonnet-4-20250514",
    };
  }

  // Free option 1: Any custom OpenAI-compatible endpoint (Groq, OpenRouter :free, Gemini OpenAI-compat, etc.)
  if (isConfigured(envMap.EVAL_API_URL)) {
    const base = envMap.EVAL_API_URL.replace(/\/+$/, "");
    const endpointUrl = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    return {
      kind: "openai-compat",
      label: "OpenAI-compatible",
      endpointUrl,
      apiKey: isConfigured(envMap.EVAL_API_KEY) ? envMap.EVAL_API_KEY : undefined,
      model: envMap.EVAL_MODEL ?? "llama-3.3-70b-versatile",
    };
  }

  // Free option 2: Local Ollama (100% free, no API key required)
  if (isConfigured(envMap.OLLAMA_MODEL)) {
    return {
      kind: "openai-compat",
      label: "Ollama (local)",
      endpointUrl: "http://localhost:11434/v1/chat/completions",
      model: envMap.OLLAMA_MODEL,
    };
  }

  // Free option 3: Cloudflare Workers AI free tier (uses existing CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN)
  if (isConfigured(envMap.CLOUDFLARE_ACCOUNT_ID) && isConfigured(envMap.CLOUDFLARE_API_TOKEN)) {
    return {
      kind: "openai-compat",
      label: "Cloudflare Workers AI",
      endpointUrl: `https://api.cloudflare.com/client/v4/accounts/${envMap.CLOUDFLARE_ACCOUNT_ID}/ai/v1/chat/completions`,
      apiKey: envMap.CLOUDFLARE_API_TOKEN,
      model: envMap.EVAL_MODEL ?? "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    };
  }

  return null;
}

async function main(): Promise<void> {
  const rootDir = path.resolve(import.meta.dirname, "..");
  const promptsPath = path.join(rootDir, "evals", "prompts.json");
  const cases = JSON.parse(fs.readFileSync(promptsPath, "utf8")) as ToolEvalCase[];

  if (cases.length !== 30) {
    throw new Error(`Expected 30 eval prompts, found ${cases.length}`);
  }

  if (process.argv.includes("--validate")) {
    console.log(`Validated ${cases.length} eval prompts in evals/prompts.json.`);
    return;
  }

  const devVars = loadDevVars(rootDir);
  const envMap: Record<string, string | undefined> = { ...devVars, ...process.env };
  const mcpServerUrl = envMap.MCP_SERVER_URL;
  const mcpAccessToken = isConfigured(envMap.MCP_ACCESS_TOKEN) ? envMap.MCP_ACCESS_TOKEN : undefined;
  const provider = resolveProvider(envMap);
  const requireApi = process.argv.includes("--require-api");
  const minPassRateFlagIdx = process.argv.indexOf("--min-pass-rate");
  const minPassRateRaw =
    minPassRateFlagIdx !== -1
      ? process.argv[minPassRateFlagIdx + 1]
      : process.env.EVAL_MIN_PASS_RATE;
  const minPassRate =
    minPassRateRaw !== undefined && minPassRateRaw !== ""
      ? Number(minPassRateRaw)
      : null;
  if (minPassRate !== null && (Number.isNaN(minPassRate) || minPassRate < 0 || minPassRate > 100)) {
    throw new Error(`Invalid --min-pass-rate value: ${minPassRateRaw}`);
  }

  if (!provider || !isConfigured(mcpServerUrl)) {
    const missing = [
      !provider
        ? "an eval provider (ANTHROPIC_API_KEY, EVAL_API_URL, OLLAMA_MODEL, or CLOUDFLARE_ACCOUNT_ID+CLOUDFLARE_API_TOKEN)"
        : null,
      !isConfigured(mcpServerUrl) ? "MCP_SERVER_URL" : null,
    ].filter(Boolean);

    if (requireApi) {
      console.error(`Missing ${missing.join(" and ")} in environment or .dev.vars.`);
      process.exit(1);
    }

    console.log(
      `Validated ${cases.length} eval prompts in evals/prompts.json. ` +
        `Skipping live LLM evals (optional: set ${missing.join(" and ")} in environment or .dev.vars to run).`,
    );
    return;
  }

  const rows: EvalRowResult[] = [];
  if (provider.kind === "anthropic") {
    for (const item of cases) {
      const result = await runAnthropicEval(item, {
        apiKey: provider.apiKey,
        model: provider.model,
        mcpServerUrl,
        mcpAccessToken,
      });
      rows.push(result);
      console.log(`${result.id}: ${result.passed ? "PASS" : "FAIL"} (${result.actualTool})`);
    }
  } else {
    const tools = await fetchMcpTools(mcpServerUrl, mcpAccessToken);
    console.log(`Loaded ${tools.length} tools from ${mcpServerUrl} for ${provider.label} (${provider.model}).`);
    for (const item of cases) {
      const result = await runOpenAiCompatEval(item, tools, {
        endpointUrl: provider.endpointUrl,
        apiKey: provider.apiKey,
        model: provider.model,
      });
      rows.push(result);
      console.log(`${result.id}: ${result.passed ? "PASS" : "FAIL"} (${result.actualTool})`);
    }
  }

  const passedCount = rows.filter((r) => r.passed).length;
  const providerLabel = provider.kind === "anthropic" ? "Anthropic MCP Connector" : provider.label;
  const tableLines = [
    "# Automated MCP Tool Eval Results",
    "",
    `- **Provider:** ${providerLabel}`,
    `- **Model:** \`${provider.model}\``,
    `- **Server:** \`${mcpServerUrl}\``,
    `- **Score:** ${passedCount}/${rows.length} (${((passedCount / rows.length) * 100).toFixed(1)}%)`,
    "",
    "| ID | Role | Expected Tool | Actual Tool | Args Match | Expected Widget | Result | Suggestion |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map(
      (r) =>
        `| ${r.id} | ${r.role} | \`${r.expectedTool}\` | \`${r.actualTool}\` | ${r.argsOk ? "Yes" : "No"} | ${r.expectedWidget} | ${r.passed ? "PASS" : "FAIL"} | ${r.note} |`,
    ),
    "",
  ];

  const outPath = path.join(rootDir, "evals", "results.md");
  fs.writeFileSync(outPath, tableLines.join("\n"), "utf8");
  const passRate = (passedCount / rows.length) * 100;
  console.log(`Wrote ${outPath} (${passedCount}/${rows.length} passed, ${passRate.toFixed(1)}%).`);

  if (minPassRate !== null && passRate < minPassRate) {
    console.error(
      `Eval pass rate ${passRate.toFixed(1)}% is below required minimum ${minPassRate}%. Blocking release.`,
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
