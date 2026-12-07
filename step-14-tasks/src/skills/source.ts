import {
  skillEntry,
  type Skill,
  type SkillReadResult,
  type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import { getCompanyPlaybook, renderCompanyPlaybookSkill } from "../playbook/store.js";
import { requireTenantContext, type TenantContext } from "../tenant/context.js";
import { logTenantEvent } from "../tenant/logger.js";
import { monthlySalesReviewFiles } from "./generated.js";

export const SHARED_SKILL_URI = "skill://monthly-sales-review/SKILL.md";
export const COMPANY_SKILL_URI = "skill://company-playbook/SKILL.md";

const SHARED_SKILL_PREFIX = "skill://monthly-sales-review/";
const COMPANY_SKILL_PREFIX = "skill://company-playbook/";

let sharedSkillPromise: Promise<Skill> | undefined;

function sharedSkill(): Promise<Skill> {
  // The shared skill never changes while the Worker isolate is warm, so build
  // its digests once. The per-company skill is rebuilt per request instead.
  sharedSkillPromise ??= skillEntry("monthly-sales-review", monthlySalesReviewFiles);
  return sharedSkillPromise;
}

interface CompanySkill {
  skill: Skill;
  markdown: string;
  version: number;
}

async function companySkill(ctx: TenantContext): Promise<CompanySkill> {
  const playbook = await getCompanyPlaybook(ctx);
  const markdown = renderCompanyPlaybookSkill(playbook);
  const skill = await skillEntry("company-playbook", { "SKILL.md": markdown });
  return {
    skill: {
      ...skill,
      _meta: {
        ...skill._meta,
        // Surfaced for hosts that show a version next to the skill name.
        "stockroom/playbook-version": String(playbook.version),
      },
    },
    markdown,
    version: playbook.version,
  };
}

function sharedFileForPath(relativePath: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(monthlySalesReviewFiles, relativePath)
    ? monthlySalesReviewFiles[relativePath]
    : undefined;
}

/** Decodes the path after a skill prefix, returning undefined on malformed input. */
function decodeSkillPath(uri: string, prefix: string): string | undefined {
  if (!uri.startsWith(prefix)) {
    return undefined;
  }
  try {
    return decodeURIComponent(uri.slice(prefix.length));
  } catch {
    return undefined;
  }
}

/** Logs only metadata: which skill was served, never its contents. */
function logSkillServed(ctx: TenantContext, skill: string, playbookVersion?: number): void {
  logTenantEvent("info", "skill_served", {
    requestId: ctx.requestId,
    orgId: ctx.orgId,
    userId: ctx.userId,
    tier: ctx.tier,
    skill,
    playbookVersion,
  });
}

/**
 * A Skills over MCP source that serves two skills to each authenticated caller:
 * the shared monthly-sales-review skill, and the company-playbook skill built
 * from the caller's own company row under row-level security.
 */
export function createStockroomSkillSource(): SkillSource {
  return {
    async list() {
      const ctx = requireTenantContext();
      const [shared, company] = await Promise.all([sharedSkill(), companySkill(ctx)]);
      logSkillServed(ctx, shared.frontmatter.name);
      logSkillServed(ctx, company.skill.frontmatter.name, company.version);
      return { skills: [shared, company.skill] };
    },

    async get(uri) {
      if (uri === SHARED_SKILL_URI) {
        const ctx = requireTenantContext();
        logSkillServed(ctx, "monthly-sales-review");
        return sharedSkill();
      }
      if (uri === COMPANY_SKILL_URI) {
        const ctx = requireTenantContext();
        const company = await companySkill(ctx);
        logSkillServed(ctx, "company-playbook", company.version);
        return company.skill;
      }
      return undefined;
    },

    async read(uri): Promise<SkillReadResult | undefined> {
      const ctx = requireTenantContext();

      const companyPath = decodeSkillPath(uri, COMPANY_SKILL_PREFIX);
      if (companyPath !== undefined) {
        if (companyPath !== "SKILL.md") {
          return undefined;
        }
        const company = await companySkill(ctx);
        logSkillServed(ctx, "company-playbook", company.version);
        return { text: company.markdown, mimeType: "text/markdown" };
      }

      const sharedPath = decodeSkillPath(uri, SHARED_SKILL_PREFIX);
      if (sharedPath === undefined) {
        return undefined;
      }
      const text = sharedFileForPath(sharedPath);
      if (text === undefined) {
        return undefined;
      }
      logSkillServed(ctx, "monthly-sales-review");
      return { text, mimeType: "text/markdown" };
    },
  };
}
