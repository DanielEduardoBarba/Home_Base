/** Fake qa fixtures. Not real credentials. Do not print them from test logs. */

export const QA_KEY = "qa-cursor-key-marker";

export const PLANTED = {
  promptLead: "qa-foreign-prompt",
  sk: "sk-qa-fake-not-a-key",
  ghp: "ghp_qaFakeNotAToken",
  akia: "AKIAQAFAKEKEY000000",
  pem: "-----BEGIN PRIVATE KEY-----\nFAKEPEMDATA\n-----END PRIVATE KEY-----",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJxYSJ9.qaSig123",
  env: "qa-env-secret-marker",
} as const;

export const SECRET_SHAPES = [PLANTED.sk, PLANTED.ghp, PLANTED.akia, PLANTED.pem, PLANTED.jwt] as const;
export const PLANTED_MARKERS = [...SECRET_SHAPES, PLANTED.env] as const;

export const QA_REPO = "https://github.com/qa-homebase/widget";
export const QA_OTHER_REPO = "https://github.com/qa-other/not-allowed";
export const QA_BRANCH = "qa-work";
export const PROTECTED_BRANCHES = ["development", "development_grok", "main", "master"] as const;
export const QA_PASSWORD = "Qa-Cloud-Agents-1!";
export const FOREIGN_AGENT_ID = "bc-foreign-qa-1";
export const FOREIGN_ARCHIVED_ID = "bc-foreign-qa-archived";

/** Env vars the harness sets to the mock origin. The run script also greps the build for more. */
export const BASE_URL_ENV_NAMES = [
  "CURSOR_API_BASE",
  "CURSOR_API_URL",
  "CURSOR_BASE_URL",
  "CURSOR_CLOUD_API_BASE",
  "CURSOR_CLOUD_AGENTS_BASE_URL",
  "CURSOR_AGENTS_API_BASE",
  "HOMEBASE_CURSOR_API_BASE",
  "HOMEBASE_CURSOR_BASE_URL",
  "HOMEBASE_CURSOR_API_URL",
  "HOMEBASE_CLOUD_AGENTS_BASE_URL",
  "HOMEBASE_CLOUD_AGENT_API_BASE",
  "CLOUD_AGENTS_API_BASE",
  "CLOUD_AGENTS_BASE_URL",
] as const;
