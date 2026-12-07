import type { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { createStockroomSkillSource } from "./source.js";

/**
 * Attaches the Skills over MCP extension to one per-request server.
 *
 * Every result is private and uncached, because the list and the
 * company-playbook content depend on the caller's verified company.
 */
export function registerSkills(server: McpServer): void {
  const skills = new SkillsExtension({
    source: createStockroomSkillSource(),
    cacheHint: { ttlMs: 0, cacheScope: "private" },
  });
  skills.attach(server);
}
