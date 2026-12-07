import { z } from "zod";
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context.js";
import { toolError } from "../tools/errors.js";

/** Confirmation tokens expire after 5 minutes. */
export const CONFIRMATION_TTL_SECONDS = 300;

/** Optional confirmation fields added to every destructive/irreversible tool's inputSchema. */
export const confirmationInputFields = {
  requestState: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .optional()
    .describe("Sealed requestState returned by an input_required elicitation response."),
  confirmationToken: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .optional()
    .describe("Two-call fallback confirmation token returned when the client does not support elicitation."),
  confirmationPhrase: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Exact confirmation phrase typed by the user to approve this destructive action."),
};

/** Output schema for `input_required` / two-call `confirmation_required` responses. */
export const confirmationOutputSchema = z.object({
  status: z.enum(["input_required", "confirmation_required"]),
  orgId: z.string(),
  tool: z.string(),
  expectedPhrase: z.string(),
  requestState: z.string().optional(),
  confirmationToken: z.string().optional(),
  message: z.string(),
});

export interface SealedConfirmationPayload {
  v: 1;
  orgId: string;
  userId: string;
  tool: string;
  argsHash: string;
  expectedPhrase: string;
  iat: number;
  exp: number;
  nonce: string;
}

export type ConfirmationVerifyResult =
  | { ok: true; payload: SealedConfirmationPayload }
  | { ok: false; reason: string };

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return null;
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

/** Computes a deterministic SHA-256 hex digest of a tool's business arguments. */
export async function hashToolArgs(args: Record<string, unknown>): Promise<string> {
  const json = JSON.stringify(canonicalize(args));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Resolves the HMAC key for sealing `requestState` and two-call confirmation tokens. */
export function resolveConfirmationHmacSecret(explicitSecret?: string): string {
  const candidate = (explicitSecret ?? env.CONFIRMATION_HMAC_SECRET ?? "").trim();
  if (candidate.length < 32) {
    throw new Error(
      "CONFIRMATION_HMAC_SECRET is missing or shorter than 32 characters. Set it via `wrangler secret put CONFIRMATION_HMAC_SECRET` or `.dev.vars`.",
    );
  }
  return candidate;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

/** Seals a `SealedConfirmationPayload` into `<payload>.<hmac>` using HMAC-SHA256. */
export async function sealConfirmationState(
  secret: string,
  params: {
    orgId: string;
    userId: string;
    tool: string;
    argsHash: string;
    expectedPhrase: string;
    nowSeconds?: number;
    ttlSeconds?: number;
  },
): Promise<string> {
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = params.ttlSeconds ?? CONFIRMATION_TTL_SECONDS;
  const payload: SealedConfirmationPayload = {
    v: 1,
    orgId: params.orgId,
    userId: params.userId,
    tool: params.tool,
    argsHash: params.argsHash,
    expectedPhrase: params.expectedPhrase,
    iat: now,
    exp: now + ttl,
    nonce: crypto.randomUUID(),
  };

  const payloadBytes = new TextEncoder().encode(JSON.stringify(payload));
  const payloadB64 = toBase64Url(payloadBytes);
  const key = await importHmacKey(secret);
  const sigBuffer = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuffer));
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies a sealed `requestState` or fallback `confirmationToken`.
 * Refuses missing, malformed, tampered, expired, cross-company, cross-user,
 * cross-tool, argument-changed, or phrase-mismatched confirmations.
 */
export async function verifyConfirmationState(
  secret: string,
  token: string,
  expected: {
    orgId: string;
    userId: string;
    tool: string;
    argsHash: string;
    confirmationPhrase?: string;
    nowSeconds?: number;
  },
): Promise<ConfirmationVerifyResult> {
  const trimmed = token.trim();
  const dotIdx = trimmed.indexOf(".");
  if (dotIdx <= 0 || dotIdx === trimmed.length - 1 || trimmed.indexOf(".", dotIdx + 1) !== -1) {
    return { ok: false, reason: "Confirmation state is malformed." };
  }

  const payloadB64 = trimmed.slice(0, dotIdx);
  const sigB64 = trimmed.slice(dotIdx + 1);
  const providedSig = fromBase64Url(sigB64);
  const payloadBytes = fromBase64Url(payloadB64);
  if (!providedSig || !payloadBytes) {
    return { ok: false, reason: "Confirmation state encoding is invalid." };
  }

  const key = await importHmacKey(secret);
  const expectedSigBuffer = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payloadB64),
  );
  const expectedSig = new Uint8Array(expectedSigBuffer);
  if (!constantTimeEqual(providedSig, expectedSig)) {
    return { ok: false, reason: "Confirmation state signature is invalid or was tampered with." };
  }

  let parsed: SealedConfirmationPayload;
  try {
    parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as SealedConfirmationPayload;
  } catch {
    return { ok: false, reason: "Confirmation state payload could not be parsed." };
  }

  if (parsed.v !== 1 || typeof parsed.exp !== "number") {
    return { ok: false, reason: "Confirmation state version is unsupported." };
  }

  const now = expected.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (parsed.exp <= now) {
    return {
      ok: false,
      reason: "Confirmation state has expired. Start the confirmation step again.",
    };
  }

  if (parsed.orgId !== expected.orgId) {
    return {
      ok: false,
      reason: "Confirmation state belongs to a different company and cannot be replayed here.",
    };
  }

  if (parsed.userId !== expected.userId) {
    return {
      ok: false,
      reason: "Confirmation state belongs to a different user and cannot be replayed.",
    };
  }

  if (parsed.tool !== expected.tool) {
    return {
      ok: false,
      reason: `Confirmation state was issued for '${parsed.tool}', not '${expected.tool}'.`,
    };
  }

  if (parsed.argsHash !== expected.argsHash) {
    return {
      ok: false,
      reason: "Tool arguments changed after confirmation was requested. Request a new confirmation.",
    };
  }

  const phrase = (expected.confirmationPhrase ?? "").trim();
  if (!phrase || phrase !== parsed.expectedPhrase) {
    return {
      ok: false,
      reason: `Confirmation phrase did not match. Type "${parsed.expectedPhrase}" exactly to confirm.`,
    };
  }

  return { ok: true, payload: parsed };
}

/** Checks whether the connected MCP client advertises form-mode elicitation. */
export function clientSupportsElicitation(server: McpServer, extra?: ServerContext): boolean {
  const metaCaps = extra?.mcpReq._meta?.["io.modelcontextprotocol/clientCapabilities"] as
    | { elicitation?: unknown }
    | undefined;
  if (metaCaps?.elicitation) {
    return true;
  }
  const caps = server.server.getClientCapabilities();
  return Boolean(caps?.elicitation);
}

export type ConfirmationGateOutcome =
  | { confirmed: true }
  | { confirmed: false; status: "input_required" | "refused"; result: CallToolResult };

/**
 * Enforces confirmation for destructive or irreversible tools:
 * - If `requestState` or `confirmationToken` is provided, verifies HMAC, expiry,
 *   company, user, tool, arguments hash, and typed confirmation phrase.
 * - Otherwise returns `input_required` with form-mode elicitation (for clients
 *   with elicitation) or a two-call fallback with a sealed `confirmationToken`.
 */
export async function requireDestructiveConfirmation(params: {
  server: McpServer;
  extra?: ServerContext;
  ctx: TenantContext;
  toolName: string;
  args: Record<string, unknown>;
  expectedPhrase: string;
  actionSummary: string;
  requestState?: string;
  confirmationToken?: string;
  confirmationPhrase?: string;
  secret?: string;
}): Promise<ConfirmationGateOutcome> {
  const secret = resolveConfirmationHmacSecret(params.secret);
  const argsHash = await hashToolArgs(params.args);
  const sealedInput = params.requestState?.trim() || params.confirmationToken?.trim() || "";

  if (sealedInput.length > 0) {
    const verified = await verifyConfirmationState(secret, sealedInput, {
      orgId: params.ctx.orgId,
      userId: params.ctx.userId,
      tool: params.toolName,
      argsHash,
      confirmationPhrase: params.confirmationPhrase,
    });
    if (!verified.ok) {
      return {
        confirmed: false,
        status: "refused",
        result: toolError(`Confirmation refused: ${verified.reason}`),
      };
    }
    return { confirmed: true };
  }

  if (params.confirmationPhrase && params.confirmationPhrase.trim().length > 0) {
    return {
      confirmed: false,
      status: "refused",
      result: toolError(
        "Confirmation refused: confirmation state/token is missing. Start the tool call without confirmationPhrase first to receive a sealed confirmation token.",
      ),
    };
  }

  const requestState = await sealConfirmationState(secret, {
    orgId: params.ctx.orgId,
    userId: params.ctx.userId,
    tool: params.toolName,
    argsHash,
    expectedPhrase: params.expectedPhrase,
  });

  if (clientSupportsElicitation(params.server, params.extra)) {
    const promptMessage = `${params.actionSummary} Type "${params.expectedPhrase}" to confirm.`;
    return {
      confirmed: false,
      status: "input_required",
      result: {
        isError: false,
        content: [
          {
            type: "text",
            text: `Confirmation required (input_required): ${promptMessage}`,
          },
        ],
        _meta: {
          "io.modelcontextprotocol/input_required": {
            mode: "form",
            message: promptMessage,
            requestedSchema: {
              type: "object",
              properties: {
                confirmationPhrase: {
                  type: "string",
                  title: "Confirmation phrase",
                  description: `Type "${params.expectedPhrase}" to confirm this action.`,
                },
              },
              required: ["confirmationPhrase"],
            },
            requestState,
          },
        },
        structuredContent: {
          status: "input_required",
          orgId: params.ctx.orgId,
          tool: params.toolName,
          expectedPhrase: params.expectedPhrase,
          requestState,
          message: promptMessage,
        },
      },
    };
  }

  // Two-call fallback for clients that do not advertise elicitation.
  const fallbackMessage = [
    `Confirmation required before running ${params.toolName}:`,
    params.actionSummary,
    "",
    `To confirm, call ${params.toolName} again with the exact same arguments plus:`,
    `- confirmationToken: "${requestState}"`,
    `- confirmationPhrase: "${params.expectedPhrase}"`,
  ].join("\n");

  return {
    confirmed: false,
    status: "input_required",
    result: {
      isError: false,
      content: [{ type: "text", text: fallbackMessage }],
      structuredContent: {
        status: "confirmation_required",
        orgId: params.ctx.orgId,
        tool: params.toolName,
        expectedPhrase: params.expectedPhrase,
        confirmationToken: requestState,
        message: fallbackMessage,
      },
    },
  };
}
