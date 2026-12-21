/**
 * Floor policy evaluator (§4.3 / F1-AC30 / F1-AC31).
 * Pure function — the only place later phases ask "may this happen".
 */
import { HttpError } from "../auth";
import { isFloorPaused, isHomeBaseTarget, type Floor } from "./floors";
import {
  DEVCON1_ENVIRONMENT_SCOPE,
  type FloorSettings,
  type ToggleKey,
} from "./settings";

/**
 * Production callers of `evaluateFloorAction`.
 * Later phases append a file:function or route id here.
 * Phase 4 release planning and the factory secrets service consult the
 * evaluator. Planning does not run git. Secrets do not call providers.
 */
export const EVALUATE_FLOOR_ACTION_CALL_SITES: readonly string[] = [
  "server/src/factory/phase4.ts:planRelease",
  "server/src/factory/secrets.ts:assertFactorySecretAllowed",
];

export type FloorActionEnv = "test" | "staging" | "production" | string;
export type FloorAccountKind = "free" | "test" | "paid" | string;

export type FloorAction =
  | ToggleKey
  | "productionDeploy"
  | "deploy"
  | "mergeDevelopmentMain"
  | "mergeDevelopmentGrok"
  | "storeSubmit"
  | "spend"
  | "createPaidAccount";

export type EvaluateFloorActionInput = {
  action: FloorAction | string;
  env?: FloorActionEnv | null;
  accountKind?: FloorAccountKind | null;
  /**
   * Display-only in phase 1 (F1-AC31). Must never refuse a write or
   * change Floor status — accepted and ignored by the evaluator.
   */
  spend?: number | null;
  /** Optional target checked with isHomeBaseTarget (F1-AC30). */
  target?: {
    projectId?: string | null;
    path?: string | null;
    name?: string | null;
    remoteUrl?: string | null;
  } | null;
};

/** Scope chips for the UI (which envs / account kinds a toggle applies to). */
export type PolicyScopeChips = {
  environments?: string[];
  accountKinds?: string[];
  note?: string;
};

export type EvaluateFloorActionResult = {
  allowed: boolean;
  reason: string;
  scope?: PolicyScopeChips;
};

function settingsOf(floor: Floor): FloorSettings {
  return floor.settings as FloorSettings;
}

function toggleOff(settings: FloorSettings, key: ToggleKey): boolean {
  return settings[key] === false;
}

function scopeForAction(
  floor: Floor,
  action: string,
): PolicyScopeChips | undefined {
  const scopedEnvActions = new Set([
    "createSecrets",
    "setupCredentials",
    "autoDeployTest",
    "deploy",
  ]);
  const scopedAccountActions = new Set([
    "vaultAccountLookup",
    "browserAccountCreation",
  ]);

  const scope: PolicyScopeChips = {};
  if (floor.isDevcon1 && scopedEnvActions.has(action)) {
    scope.environments = [...DEVCON1_ENVIRONMENT_SCOPE];
    scope.note = "DevCon1: test/staging only";
  }
  if (scopedAccountActions.has(action)) {
    scope.accountKinds = ["free", "test"];
    scope.note = scope.note
      ? `${scope.note}; free/test accounts only`
      : "free/test accounts only";
  }
  if (action === "productionDeploy") {
    scope.environments = ["production"];
    scope.note = floor.isDevcon1
      ? "productionDeploy is not a toggle; refused on DevCon1 Floors"
      : "productionDeploy follows existing gates (not a Floor toggle)";
  }
  return Object.keys(scope).length ? scope : undefined;
}

function mapActionToToggle(action: string): ToggleKey | null {
  const direct: Record<string, ToggleKey> = {
    spendWithoutAsking: "spendWithoutAsking",
    spend: "spendWithoutAsking",
    newPaidAccounts: "newPaidAccounts",
    createPaidAccount: "newPaidAccounts",
    createSecrets: "createSecrets",
    setupCredentials: "setupCredentials",
    vaultAccountLookup: "vaultAccountLookup",
    browserAccountCreation: "browserAccountCreation",
    autoDeployTest: "autoDeployTest",
    autoMergeDevelopmentMain: "autoMergeDevelopmentMain",
    mergeDevelopmentMain: "autoMergeDevelopmentMain",
    autoMergeDevelopmentGrok: "autoMergeDevelopmentGrok",
    mergeDevelopmentGrok: "autoMergeDevelopmentGrok",
    autoStoreSubmit: "autoStoreSubmit",
    storeSubmit: "autoStoreSubmit",
    auditorEnabled: "auditorEnabled",
    autoCreateBots: "autoCreateBots",
    autoRollback: "autoRollback",
    assetsViaChatGpt: "assetsViaChatGpt",
    mailerEscalations: "mailerEscalations",
    diamond1Required: "diamond1Required",
    diamond2Required: "diamond2Required",
  };
  return direct[action] ?? null;
}

/**
 * Evaluate whether a Floor may perform an action.
 * Spend cap / spend figure is never consulted (F1-AC31).
 */
export function evaluateFloorAction(
  floor: Floor,
  input: EvaluateFloorActionInput,
): EvaluateFloorActionResult {
  void input.spend; // AC31 — display only

  const action = String(input.action || "").trim();
  const env = String(input.env || "").trim().toLowerCase();
  const accountKind = String(input.accountKind || "").trim().toLowerCase();
  const settings = settingsOf(floor);
  const scope = scopeForAction(floor, action);

  if (
    input.target &&
    isHomeBaseTarget({
      projectId: input.target.projectId,
      path: input.target.path,
      name: input.target.name,
      remoteUrl: input.target.remoteUrl,
    })
  ) {
    return {
      allowed: false,
      reason: "a Floor may not target Home Base itself",
      scope,
    };
  }

  if (isFloorPaused(floor)) {
    return { allowed: false, reason: "floor is paused", scope };
  }

  // productionDeploy is not a toggle — always gated; refuse on DevCon1 Floors.
  if (action === "productionDeploy" || (action === "deploy" && env === "production")) {
    if (floor.isDevcon1) {
      return {
        allowed: false,
        reason: "production deploy refused on a DevCon1 Floor",
        scope: scopeForAction(floor, "productionDeploy"),
      };
    }
    return {
      allowed: true,
      reason: "production deploy permitted (existing gates apply outside evaluator)",
      scope: scopeForAction(floor, "productionDeploy"),
    };
  }

  // DevCon1: production secret / credential-setup refused even if toggle is on.
  if (
    floor.isDevcon1 &&
    env === "production" &&
    (action === "createSecrets" || action === "setupCredentials")
  ) {
    return {
      allowed: false,
      reason: `production ${action} refused on a DevCon1 Floor`,
      scope,
    };
  }

  const toggle = mapActionToToggle(action);

  // DevCon1 scoped env toggles: only test/staging.
  if (
    floor.isDevcon1 &&
    toggle &&
    (toggle === "createSecrets" ||
      toggle === "setupCredentials" ||
      toggle === "autoDeployTest")
  ) {
    if (env && env !== "test" && env !== "staging") {
      return {
        allowed: false,
        reason: `${toggle} allowed only for test/staging on a DevCon1 Floor`,
        scope,
      };
    }
  }

  // Account-scoped toggles: free/test only (both product and DevCon1 defaults).
  if (
    toggle &&
    (toggle === "vaultAccountLookup" || toggle === "browserAccountCreation")
  ) {
    if (accountKind && accountKind !== "free" && accountKind !== "test") {
      return {
        allowed: false,
        reason: `${toggle} allowed only for free/test accounts`,
        scope,
      };
    }
  }

  if (toggle && toggleOff(settings, toggle)) {
    return {
      allowed: false,
      reason: `${toggle} is off`,
      scope,
    };
  }

  if (!action) {
    return { allowed: false, reason: "action required", scope };
  }

  if (
    mapActionToToggle(action) == null &&
    action !== "productionDeploy" &&
    action !== "deploy"
  ) {
    throw new HttpError(400, `unknown action: ${action}`);
  }

  return {
    allowed: true,
    reason: "allowed",
    scope,
  };
}
