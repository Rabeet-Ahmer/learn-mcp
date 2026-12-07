import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireVerifiedAuthContext } from "../auth/context.js";
import { forTenant } from "../db/client.js";
import { auditToolCall } from "../security/audit.js";
import { guardToolAccess } from "../security/guard.js";
import { toToolError } from "./errors.js";

const describeSchemaInputSchema = z.object({
  schema: z
    .enum(["all", "public", "staging"])
    .default("all")
    .describe(
      "Which schema to inspect: 'public' (normalized 3NF sales tables), 'staging' (flat spreadsheet and 1NF/2NF tables), or 'all'.",
    ),
});

const columnInfoSchema = z.object({
  name: z.string(),
  dataType: z.string(),
  nullable: z.boolean(),
});

const constraintInfoSchema = z.object({
  name: z.string(),
  type: z.string(),
  definition: z.string(),
});

const tableInfoSchema = z.object({
  schema: z.string(),
  tableName: z.string(),
  columns: z.array(columnInfoSchema),
  constraints: z.array(constraintInfoSchema),
});

const describeSchemaOutputSchema = z.object({
  orgId: z.string(),
  schemaFilter: z.enum(["all", "public", "staging"]),
  tableCount: z.number().int(),
  tables: z.array(tableInfoSchema),
});

interface ColumnRow {
  table_schema: string;
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: "YES" | "NO";
}

interface ConstraintRow {
  table_schema: string;
  table_name: string;
  constraint_name: string;
  constraint_type: string;
  definition: string;
}

const CONSTRAINT_TYPE_LABEL: Record<string, string> = {
  p: "PRIMARY KEY",
  f: "FOREIGN KEY",
  u: "UNIQUE",
  c: "CHECK",
};

/** Registers the read-only `describe_schema` tool on a per-request `McpServer` instance. */
export function registerDescribeSchemaTool(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe Sales Schema",
      description:
        "Use this tool when the user asks how the Stockroom sales database is designed, which tables, columns, primary keys, foreign keys, or constraints exist, or how the schema progressed from staging.flat_sales through 1NF/2NF/3NF. Read-only; never runs model-supplied SQL.",
      inputSchema: describeSchemaInputSchema,
      outputSchema: describeSchemaOutputSchema,
      annotations: {
        title: "Describe Sales Schema",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ schema }) => {
      const ctx = requireVerifiedAuthContext();
      try {
        const denied = await guardToolAccess(ctx, {
          tool: "describe_schema",
          scope: "mcp:read",
        });
        if (denied) {
          return denied;
        }
        const schemas = schema === "all" ? ["public", "staging"] : [schema];
        auditToolCall({ ctx, tool: "describe_schema", outcome: "allowed" });

        const { columnRows, constraintRows } = await forTenant(ctx, async (tx) => {
          const cols = await tx.query<ColumnRow>(
            `SELECT
               c.table_schema,
               c.table_name,
               c.column_name,
               c.data_type,
               c.is_nullable
             FROM information_schema.columns AS c
             JOIN information_schema.tables AS t
               ON t.table_schema = c.table_schema
              AND t.table_name = c.table_name
             WHERE t.table_type = 'BASE TABLE'
               AND c.table_schema = ANY($1::text[])
               AND c.table_name <> 'schema_migrations'
             ORDER BY
               CASE c.table_schema WHEN 'public' THEN 1 ELSE 2 END,
               c.table_name ASC,
               c.ordinal_position ASC`,
            [schemas],
          );
          const cons = await tx.query<ConstraintRow>(
            `SELECT
               n.nspname AS table_schema,
               cls.relname AS table_name,
               con.conname AS constraint_name,
               con.contype::text AS constraint_type,
               pg_get_constraintdef(con.oid) AS definition
             FROM pg_constraint AS con
             JOIN pg_class AS cls ON cls.oid = con.conrelid
             JOIN pg_namespace AS n ON n.oid = cls.relnamespace
             WHERE n.nspname = ANY($1::text[])
               AND cls.relname <> 'schema_migrations'
               AND con.contype IN ('p', 'f', 'u', 'c')
             ORDER BY n.nspname ASC, cls.relname ASC, con.contype ASC, con.conname ASC`,
            [schemas],
          );
          return { columnRows: cols, constraintRows: cons };
        });

        const tableMap = new Map<
          string,
          {
            schema: string;
            tableName: string;
            columns: Array<{ name: string; dataType: string; nullable: boolean }>;
            constraints: Array<{ name: string; type: string; definition: string }>;
          }
        >();

        for (const col of columnRows) {
          const key = `${col.table_schema}.${col.table_name}`;
          let entry = tableMap.get(key);
          if (!entry) {
            entry = {
              schema: col.table_schema,
              tableName: col.table_name,
              columns: [],
              constraints: [],
            };
            tableMap.set(key, entry);
          }
          entry.columns.push({
            name: col.column_name,
            dataType: col.data_type,
            nullable: col.is_nullable === "YES",
          });
        }

        for (const con of constraintRows) {
          const key = `${con.table_schema}.${con.table_name}`;
          const entry = tableMap.get(key);
          if (!entry) {
            continue;
          }
          entry.constraints.push({
            name: con.constraint_name,
            type: CONSTRAINT_TYPE_LABEL[con.constraint_type] ?? con.constraint_type,
            definition: con.definition,
          });
        }

        const tables = Array.from(tableMap.values());
        const summary =
          tables.length === 0
            ? `No tables found for schema filter "${schema}". Run \`npm run db:migrate\` first.`
            : tables
                .map((table) => {
                  const cols = table.columns
                    .map((c) => `  - ${c.name}: ${c.dataType}${c.nullable ? "" : " NOT NULL"}`)
                    .join("\n");
                  const cons =
                    table.constraints.length === 0
                      ? "  (no keys/constraints)"
                      : table.constraints
                          .map((c) => `  - [${c.type}] ${c.definition}`)
                          .join("\n");
                  return `### ${table.schema}.${table.tableName}\nColumns:\n${cols}\nKeys & Constraints:\n${cons}`;
                })
                .join("\n\n");

        return {
          content: [{ type: "text", text: summary }],
          structuredContent: {
            orgId: ctx.orgId,
            schemaFilter: schema,
            tableCount: tables.length,
            tables,
          },
        };
      } catch (error) {
        return toToolError(
          error,
          "Unable to describe the sales schema right now. Retry describe_schema.",
        );
      }
    },
  );
}
