-- Better Auth @better-auth/sso schema for Cloudflare D1
-- Links an enterprise company's OIDC (or SAML) identity provider to its organization.

CREATE TABLE IF NOT EXISTS "ssoProvider" (
  "id" text NOT NULL PRIMARY KEY,
  "issuer" text NOT NULL,
  "oidcConfig" text,
  "samlConfig" text,
  "userId" text REFERENCES "user" ("id") ON DELETE CASCADE,
  "providerId" text NOT NULL UNIQUE,
  "organizationId" text REFERENCES "organization" ("id") ON DELETE CASCADE,
  "domain" text NOT NULL
);

CREATE INDEX IF NOT EXISTS "ssoProvider_userId_idx" ON "ssoProvider" ("userId");
CREATE INDEX IF NOT EXISTS "ssoProvider_organizationId_idx" ON "ssoProvider" ("organizationId");
CREATE INDEX IF NOT EXISTS "ssoProvider_domain_idx" ON "ssoProvider" ("domain");
