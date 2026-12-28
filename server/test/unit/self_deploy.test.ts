import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "hb-self-deploy-"));
mkdirSync(root, { recursive: true });
if (!process.env.HOMEBASE_HOME) process.env.HOMEBASE_HOME = root;
if (!process.env.HOMEBASE_RUNTIME) process.env.HOMEBASE_RUNTIME = join(root, ".runtime");
delete process.env.HOMEBASE_TRUSTED_PROXIES;

const { AUTH_PATH, LOCKOUT_PATH, LOCAL_LOCKOUT_PATH, RUNTIME_DIR } = await import(
  "../../src/config"
);
mkdirSync(RUNTIME_DIR, { recursive: true });
const sd = await import("../../src/self_deploy");
const sudo = await import("../../src/sudo");
const tools = await import("../../src/homebase_tools");
const files = await import("../../src/files");
const auth = await import("../../src/auth");
const mcp = await import("../../src/mcp_server");
const { app } = await import("../../src/app");
const cookies = await import("../../src/session_cookie");
const { upsertProjectFromInput } = await import("../../src/config");

const describeIso = describe;

const OWNER = "SelfDeployOwner1!";
const DUMMY_SUDO = "unit-test-sudo-not-real";

afterEach(() => {
  sd._resetSelfDeployArmForTests();
  for (const name of [
    "self_deploy.key",
    "self_deploy.pass.enc",
    "self_deploy.json",
    "self_deploy.audit.jsonl",
    "sudo_askpass.pass",
    "sudo_askpass.meta",
    "sudo_askpass.pending",
  ]) {
    try {
      rmSync(join(RUNTIME_DIR, name), { force: true });
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

function setCookieLines(res: Response): string[] {
  const anyHeaders = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === "function") return anyHeaders.getSetCookie();
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
}

function cookieHeader(res: Response): string {
  return setCookieLines(res)
    .map((l) => l.split(";")[0])
    .filter(Boolean)
    .join("; ");
}

function csrfFrom(res: Response): string {
  const line = setCookieLines(res).find((l) =>
    l.toLowerCase().startsWith(`${cookies.CSRF_COOKIE}=`.toLowerCase()),
  );
  if (!line) return "";
  return decodeURIComponent(line.split("=")[1]?.split(";")[0] || "");
}

async function loginSession(): Promise<{ cookie: string; csrf: string }> {
  // Shared preload runtime: pin a known owner password for this suite.
  for (const p of [AUTH_PATH, LOCKOUT_PATH, LOCAL_LOCKOUT_PATH]) {
    try {
      rmSync(p, { force: true });
    } catch {
      /* ignore */
    }
  }
  auth.bootstrapPassword(OWNER);
  const res = await app.request(
    new Request("http://127.0.0.1/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: OWNER }),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { csrfToken?: string };
  return {
    cookie: cookieHeader(res),
    csrf: body.csrfToken || csrfFrom(res),
  };
}

function homebaseProject() {
  const dir = join(root, "homebase-proj");
  mkdirSync(root, { recursive: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "build.sh"), "#!/bin/sh\necho deploy-stub\n", { mode: 0o755 });
  return upsertProjectFromInput({
    id: "homebase",
    name: "Home Base",
    path: dir,
    actions: [
      {
        id: "deploy",
        label: "Deploy self",
        script: "./build.sh",
        args: ["--deploy"],
        kind: "ship",
        group: "ship",
      },
    ],
  });
}

describeIso("self-deploy gate", () => {
  test("defaults off and password not saved", () => {
    const status = sd.selfDeployStatus();
    expect(status.enabled).toBe(false);
    expect(status.passwordSaved).toBe(false);
    expect(sd.canAutoSelfDeploy()).toBe(false);
    expect(JSON.stringify(status)).not.toContain(DUMMY_SUDO);
  });

  test("saved password is encrypted at rest and never returned in status", () => {
    sd.saveSelfDeployPassword(DUMMY_SUDO);
    const status = sd.selfDeployStatus();
    expect(status.passwordSaved).toBe(true);
    expect(JSON.stringify(status)).not.toContain(DUMMY_SUDO);
    const blob = readFileSync(join(RUNTIME_DIR, "self_deploy.pass.enc"), "utf8");
    expect(blob).not.toContain(DUMMY_SUDO);
    const parsed = JSON.parse(blob) as { v: number; iv: string; tag: string; ct: string };
    expect(parsed.v).toBe(1);
    expect(parsed.ct.length).toBeGreaterThan(8);
    const key = readFileSync(join(RUNTIME_DIR, "self_deploy.key"));
    expect(key.length).toBeGreaterThanOrEqual(32);
    expect(key.toString("utf8")).not.toContain(DUMMY_SUDO);
  });

  test("MCP/bot callers cannot read, set, delete, or enable via tools", () => {
    const mcpTools = tools.buildHomebaseTools("", false, {}, "mcp");
    const cursor = tools.buildHomebaseTools("homebase", false, {}, "cursor");
    for (const bag of [mcpTools, cursor]) {
      expect(bag.homebase_self_deploy_set).toBeUndefined();
      expect(bag.homebase_self_deploy_enable).toBeUndefined();
      expect(bag.homebase_settings_set).toBeUndefined();
      const names = Object.keys(bag).join(" ");
      expect(names).not.toMatch(/self_deploy_password|sudo_password|enable_self_deploy/);
    }
    expect(mcpTools.homebase_self_deploy).toBeDefined();
    expect(tools.HUMAN_ONLY_CAPABILITIES.join(" ")).toMatch(/Self-deploy/);
  });

  test("authorize refuses when off or when no password is saved", () => {
    const project = {
      id: "homebase",
      name: "Home Base",
      actions: [{ id: "deploy", label: "Deploy self", script: "./build.sh", args: ["--deploy"] }],
    };
    const off = sd.authorizeAiSelfDeploy({
      source: "mcp",
      actor: "grok",
      project,
      actionId: "deploy",
    });
    expect(off.ok).toBe(false);
    sd.setSelfDeployEnabled(true);
    const noPw = sd.authorizeAiSelfDeploy({
      source: "mcp",
      actor: "grok",
      project,
      actionId: "deploy",
    });
    expect(noPw.ok).toBe(false);
  });

  test("authorize allows when on and saved, without exposing the password", () => {
    sd.saveSelfDeployPassword(DUMMY_SUDO);
    sd.setSelfDeployEnabled(true);
    const project = {
      id: "homebase",
      name: "Home Base",
      actions: [{ id: "deploy", label: "Deploy self", script: "./build.sh", args: ["--deploy"] }],
    };
    const gate = sd.authorizeAiSelfDeploy({
      source: "mcp",
      actor: "grok",
      project,
      actionId: "deploy",
    });
    expect(gate.ok).toBe(true);
    expect(JSON.stringify(gate)).not.toContain(DUMMY_SUDO);
    expect(sd.canAutoSelfDeploy()).toBe(true);
  });

  test("turning the switch off or deleting the password stops automated deploys", () => {
    sd.saveSelfDeployPassword(DUMMY_SUDO);
    sd.setSelfDeployEnabled(true);
    expect(sd.canAutoSelfDeploy()).toBe(true);
    sd.setSelfDeployEnabled(false);
    expect(sd.canAutoSelfDeploy()).toBe(false);
    sd.setSelfDeployEnabled(true);
    sd.deleteSelfDeployPassword();
    expect(sd.selfDeployPasswordSaved()).toBe(false);
    expect(sd.canAutoSelfDeploy()).toBe(false);
  });

  test("armed deploy injects sudo for askpass and does not put the password in status", async () => {
    sd.saveSelfDeployPassword(DUMMY_SUDO);
    sd.setSelfDeployEnabled(true);
    sd.armSelfDeploy({ source: "mcp", actor: "grok" });
    sudo.ensureAskpass();
    const pending = await sudo.requestSudoPrompt({
      id: "self-deploy-sudo-1",
      command: "homebased detached deploy",
      prompt: "[sudo] password required",
    });
    expect(pending.id).toBe("self-deploy-sudo-1");
    const released = sudo.releaseSudoPassword({ id: "self-deploy-sudo-1" });
    expect(released.password).toBe(DUMMY_SUDO);
    expect(JSON.stringify(sd.selfDeployStatus())).not.toContain(DUMMY_SUDO);
    const audit = readFileSync(join(RUNTIME_DIR, "self_deploy.audit.jsonl"), "utf8");
    expect(audit).not.toContain(DUMMY_SUDO);
  });

  test("MCP homebase_self_deploy refuses when off", async () => {
    homebaseProject();
    const mcpTools = tools.buildMcpTools();
    const raw = await mcpTools.homebase_self_deploy!.execute({});
    expect(raw).not.toContain(DUMMY_SUDO);
    const body = JSON.parse(raw) as { ok?: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(String(body.error || "")).toMatch(/off|Settings/i);
  });

  test("MCP homebase_self_deploy can proceed when on and saved, without exposing the password", async () => {
    homebaseProject();
    sd.saveSelfDeployPassword(DUMMY_SUDO);
    sd.setSelfDeployEnabled(true);
    const mcpTools = tools.buildMcpTools();
    const raw = await mcpTools.homebase_self_deploy!.execute({});
    expect(raw).not.toContain(DUMMY_SUDO);
    const audit = existsSync(join(RUNTIME_DIR, "self_deploy.audit.jsonl"))
      ? readFileSync(join(RUNTIME_DIR, "self_deploy.audit.jsonl"), "utf8")
      : "";
    expect(audit).toMatch(/allowed/);
    expect(audit).not.toContain(DUMMY_SUDO);
  });

  test("Files API cannot read the encrypted password or key", () => {
    sd.saveSelfDeployPassword(DUMMY_SUDO);
    const project = homebaseProject();
    expect(() => files.readFile(project, join(RUNTIME_DIR, "self_deploy.pass.enc"))).toThrow(
      /Permission denied|self-deploy/,
    );
    expect(() => files.readFile(project, join(RUNTIME_DIR, "self_deploy.key"))).toThrow(
      /Permission denied|self-deploy/,
    );
  });

  test("hooks deny reading self-deploy secrets", () => {
    const deny = sd.decideSelfDeployHook({
      event: "preToolUse",
      tool: "Read",
      command: "",
      payload: { tool_name: "Read", path: "/var/lib/homebased/.runtime/self_deploy.pass.enc" },
      unattended: true,
    });
    expect(deny?.permission).toBe("deny");
  });
});

describeIso("self-deploy GUI vs MCP HTTP", () => {
  test("GUI can see saved/not-saved and delete; MCP token cannot", async () => {
    const session = await loginSession();
    const get1 = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        headers: { cookie: session.cookie },
      }),
    );
    expect(get1.status).toBe(200);
    const empty = (await get1.json()) as { enabled: boolean; passwordSaved: boolean };
    expect(empty.enabled).toBe(false);
    expect(empty.passwordSaved).toBe(false);

    const save = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        method: "POST",
        headers: {
          cookie: session.cookie,
          "content-type": "application/json",
          "X-CSRF-Token": session.csrf,
        },
        body: JSON.stringify({ password: DUMMY_SUDO, ownerPassword: OWNER }),
      }),
    );
    expect(save.status).toBe(200);
    const saved = (await save.json()) as Record<string, unknown>;
    expect(saved.passwordSaved).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(DUMMY_SUDO);

    const minted = mcp.mintMcpToken("self-deploy-test");
    const mcpGet = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        headers: { authorization: `Bearer ${minted.token}` },
      }),
    );
    expect(mcpGet.status).toBe(403);
    const mcpBody = (await mcpGet.json()) as { detail?: { code?: string } };
    expect(mcpBody.detail?.code).toBe("mcp_not_for_web");

    const mcpPost = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        method: "POST",
        headers: {
          authorization: `Bearer ${minted.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ enabled: true, password: DUMMY_SUDO, ownerPassword: OWNER }),
      }),
    );
    expect(mcpPost.status).toBe(403);

    const mcpDel = await app.request(
      new Request("http://127.0.0.1/api/self-deploy/password", {
        method: "DELETE",
        headers: { authorization: `Bearer ${minted.token}` },
      }),
    );
    expect(mcpDel.status).toBe(403);

    const del = await app.request(
      new Request("http://127.0.0.1/api/self-deploy/password", {
        method: "DELETE",
        headers: {
          cookie: session.cookie,
          "X-CSRF-Token": session.csrf,
        },
      }),
    );
    expect(del.status).toBe(200);
    const after = (await del.json()) as { passwordSaved: boolean };
    expect(after.passwordSaved).toBe(false);
    expect(JSON.stringify(after)).not.toContain(DUMMY_SUDO);
  });

  test("enabling the switch requires the Home Base password", async () => {
    const session = await loginSession();
    const bad = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        method: "POST",
        headers: {
          cookie: session.cookie,
          "content-type": "application/json",
          "X-CSRF-Token": session.csrf,
        },
        body: JSON.stringify({ enabled: true, ownerPassword: "wrong-password" }),
      }),
    );
    expect(bad.status).toBe(401);
    expect(sd.selfDeployEnabled()).toBe(false);
  });
});
