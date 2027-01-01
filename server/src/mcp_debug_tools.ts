/**
 * Owner-only setup steps opened by MCP debug access.
 * Listed on /mcp only while the toggle is on. Every handler re-checks it.
 */
import { HttpError } from "./auth";
import { loadProjects } from "./config";
import type { HomebaseToolDef, McpFeatureId } from "./homebase_tools";
import { getMcpRequestContext } from "./mcp_context";
import { runMcpDebugAction } from "./mcp_debug_access";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const json = (data: unknown) => JSON.stringify(data, null, 2);
const S = (description?: string) => ({ type: "string", ...(description ? { description } : {}) });

async function registerVerifier(args: Record<string, unknown>) {
  const floorId = str(args.floorId);
  const caller = String(getMcpRequestContext()?.actorId || "");
  const tokenId = str(args.tokenId) || caller;
  const role = str(args.role);
  const botArg = str(args.botId);
  const target = `floor ${floorId} verifier ${tokenId} as ${botArg || role}`;
  return runMcpDebugAction("factory.verifier.register", target, async (principalId) => {
    const { getFloor } = await import("./factory/floors");
    const { addFactoryBot, getFloorAuditor, listFloorTeam } = await import("./factory/bots");
    const op = await import("./factory/operator");
    const { listMcpTokens } = await import("./mcp_server");
    if (str(args.tokenId) && op.normalizePrincipalId(tokenId) !== op.normalizePrincipalId(principalId)) {
      throw new HttpError(403, "MCP debug access may only register the calling token");
    }
    const actor = { type: "system" as const, id: principalId, label: "mcp-debug" };
    op.assertVerifierRegistrar(actor);
    const floor = getFloor(floorId);
    if (!floor) throw new HttpError(404, "floor not found");
    op.assertVerifierCandidate(floor.id, tokenId);
    if (!listMcpTokens().some((t) => t.id === tokenId)) {
      throw new HttpError(400, "tokenId must be the id of an existing MCP token");
    }
    let botId = botArg;
    if (botId) {
      const bot = listFloorTeam(floor.id).find((b) => b.id === botId);
      if (role && bot && bot.factoryRole !== role) throw new HttpError(400, "botId does not match role");
    } else if (role === "auditor") {
      botId = getFloorAuditor(floor.id)?.id || "";
    } else if (role === "qa_tester") {
      const seat =
        listFloorTeam(floor.id).find((b) => b.factoryRole === "qa_tester") ||
        (await addFactoryBot(floor, "qa_tester", { name: "QA tester" }));
      botId = seat.id;
    } else {
      throw new HttpError(400, "botId or role (qa_tester | auditor) required");
    }
    return { verifier: op.registerFloorVerifier({ floorId: floor.id, tokenId, botId, actor }) };
  });
}

async function approveSpec(args: Record<string, unknown>) {
  const floorId = str(args.floorId);
  return runMcpDebugAction("factory.spec.approve", `floor ${floorId}`, async (principalId) => {
    const { getFloor, assertFloorNotPaused } = await import("./factory/floors");
    const { approveDanGate } = await import("./factory/lifecycle");
    const { verifyChain } = await import("./factory/ledger");
    const floor = getFloor(floorId);
    if (!floor) throw new HttpError(404, "floor not found");
    if (floor.status !== "active") throw new HttpError(409, "floor is archived");
    assertFloorNotPaused(floor, "approve");
    if (!verifyChain(floor.id).ok) throw new HttpError(409, "ledger integrity failed");
    const { assertShownSpecSha } = await import("./factory/spec_review");
    assertShownSpecSha(floor, args.sha);
    const approved = approveDanGate({
      floorId: floor.id,
      gate: "spec",
      actor: { type: "system", id: principalId, label: "mcp-debug" },
    });
    const { syncOwnerApprovalFromGate } = await import("./factory/owner_approval");
    syncOwnerApprovalFromGate(floor.id);
    return approved;
  });
}

async function setCredentials(args: Record<string, unknown>) {
  const expoToken = str(args.expoToken);
  const keyId = str(args.ascKeyId);
  const issuerId = str(args.ascIssuerId);
  const p8 = str(args.ascP8);
  const asc = Boolean(keyId || issuerId || p8);
  const slots = [...(expoToken ? ["expoToken"] : []), ...(asc ? ["appleAsc"] : [])];
  return runMcpDebugAction("expo.credentials.set", `slots ${slots.join(", ") || "none"}`, async () => {
    const creds = await import("./expo_credentials");
    if (!slots.length) throw new HttpError(400, "expoToken or ascKeyId, ascIssuerId, and ascP8 required");
    // Validate both before writing either. Messages never echo input.
    if (asc && (!keyId || !issuerId || !p8.includes("PRIVATE KEY"))) {
      throw new HttpError(400, "App Store Connect key ID, issuer ID, and .p8 are required");
    }
    try {
      if (expoToken) creds.saveExpoAuth({ kind: "token", token: expoToken });
      if (asc) {
        creds.saveAppleAuth({
          kind: "asc",
          keyId,
          issuerId,
          p8,
          teamId: str(args.ascTeamId) || undefined,
          teamType: str(args.ascTeamType) || undefined,
        });
      }
      return { ok: true, saved: slots, ...creds.expoCredentialSavedFlags() };
    } catch (err) {
      if (err instanceof creds.ExpoCredentialStoreError) throw new HttpError(500, err.message);
      throw new HttpError(500, "could not save credentials");
    }
  });
}

async function setSubmitAllow(args: Record<string, unknown>) {
  const projectId = str(args.projectId);
  const allowed = args.allowed;
  return runMcpDebugAction("expo.submit_allow.set", `project ${projectId} allowed=${String(allowed)}`, async () => {
    if (typeof allowed !== "boolean") throw new HttpError(400, "allowed must be true or false");
    const project = loadProjects().get(projectId);
    if (!project) throw new HttpError(404, "project not found");
    const { projectLooksLikeExpo } = await import("./expo_eas");
    if (allowed && !projectLooksLikeExpo(project)) throw new HttpError(400, "project is not an Expo project");
    const { setMcpSubmitAllowed } = await import("./expo_credentials");
    setMcpSubmitAllowed(project.id, allowed);
    return { ok: true, projectId: project.id, allowed };
  });
}

function tool(
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  run: (args: Record<string, unknown>) => Promise<unknown>,
): HomebaseToolDef {
  return {
    description: `${description} Only while the owner has debug access on. Audited.`,
    parameters: { type: "object", properties, required },
    execute: async (args) => json(await run(args || {})),
  };
}

export const MCP_DEBUG_TOOLS: Record<string, { feature: McpFeatureId; def: HomebaseToolDef }> = {
  homebase_factory_verifier_register: {
    feature: "factory",
    def: tool(
      "Register the calling MCP token as a Floor's QA tester or Auditor. Omit tokenId, or pass the caller's own id. " +
        "A different tokenId is refused. Pass botId or role. The operator token is refused, and a token that produced items or submitted evidence on the Floor is refused.",
      { floorId: S(), tokenId: S("MCP token id; must be the caller when set"), botId: S(), role: S("qa_tester | auditor") },
      ["floorId"],
      registerVerifier,
    ),
  },
  homebase_factory_spec_approve: {
    feature: "factory",
    def: tool(
      "Approve the spec gate of a Floor on the spec1 stage. Requires the shown spec commit SHA. Does not advance the Floor.",
      { floorId: S(), sha: S("Full spec commit SHA that was shown for this gate") },
      ["floorId", "sha"],
      approveSpec,
    ),
  },
  homebase_expo_credentials_set: {
    feature: "projects",
    def: tool(
      "Save the Expo access token and/or the App Store Connect API key. Write-only; never returns secrets.",
      { expoToken: S(), ascKeyId: S(), ascIssuerId: S(), ascP8: S(".p8 private key text"), ascTeamId: S(), ascTeamType: S() },
      [],
      setCredentials,
    ),
  },
  homebase_expo_submit_allow_set: {
    feature: "projects",
    def: tool(
      "Set the per-project Allow MCP submit to Apple setting.",
      { projectId: S(), allowed: { type: "boolean" } },
      ["projectId", "allowed"],
      setSubmitAllow,
    ),
  },
};
