import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";

const root = mkdtempSync(join(tmpdir(), "hb-self-deploy-"));
mkdirSync(root, { recursive: true });
if (!process.env.HOMEBASE_HOME) process.env.HOMEBASE_HOME = root;
if (!process.env.HOMEBASE_RUNTIME) process.env.HOMEBASE_RUNTIME = join(root, ".runtime");
process.env.HOMEBASE_SELF_DEPLOY_TEST = "1";
process.env.HOMEBASE_SELF_DEPLOY_DIR = join(process.env.HOMEBASE_RUNTIME, "self-deploy");
delete process.env.HOMEBASE_TRUSTED_PROXIES;

const { AUTH_PATH, JWT_SECRET_PATH, LOCKOUT_PATH, LOCAL_LOCKOUT_PATH, RUNTIME_DIR, loadProjects } =
  await import("../../src/config");
mkdirSync(RUNTIME_DIR, { recursive: true });
const sd = await import("../../src/self_deploy");
const tools = await import("../../src/homebase_tools");
const files = await import("../../src/files");
const auth = await import("../../src/auth");
const mcp = await import("../../src/mcp_server");
const { app } = await import("../../src/app");
const cookies = await import("../../src/session_cookie");
const { upsertProjectFromInput } = await import("../../src/config");

const OWNER = "SelfDeployOwner1!";
const DUMMY_SUDO = "unit-test-sudo-not-real";

afterEach(() => {
  sd._resetSelfDeployForTests();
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

describe("self-deploy gate", () => {
  test("defaults off and stores no password", () => {
    const status = sd.selfDeployStatus();
    expect(status.enabled).toBe(false);
    expect(status.privilegeInstalled).toBe(false);
    expect("passwordSaved" in status).toBe(false);
    expect(sd.canAutoSelfDeploy()).toBe(false);
    expect(existsSync(join(RUNTIME_DIR, "self_deploy.key"))).toBe(false);
    expect(existsSync(join(RUNTIME_DIR, "self_deploy.pass.enc"))).toBe(false);
  });

  test("legacy password files are purged and cannot be read back", () => {
    writeFileSync(join(RUNTIME_DIR, "self_deploy.key"), "not-a-real-key-material!!!!!");
    writeFileSync(join(RUNTIME_DIR, "self_deploy.pass.enc"), DUMMY_SUDO);
    sd.purgeLegacySelfDeployPassword();
    expect(existsSync(join(RUNTIME_DIR, "self_deploy.key"))).toBe(false);
    expect(existsSync(join(RUNTIME_DIR, "self_deploy.pass.enc"))).toBe(false);
    const status = sd.selfDeployStatus();
    expect(JSON.stringify(status)).not.toContain(DUMMY_SUDO);
  });

  test("enabling refuses when Home Base is not root", () => {
    homebaseProject();
    if (typeof process.getuid === "function" && process.getuid() === 0) return;
    expect(() => sd.setSelfDeployEnabled(true)).toThrow(/not running as root|root/i);
    expect(sd.selfDeployEnabled()).toBe(false);
    expect(() => sd.verifySelfDeployProtections()).toThrow(/not running as root|root/i);
  });

  test("helper deploys only verified origin/development_grok, never the writable checkout", () => {
    const script = sd.renderSelfDeployHelper("https://github.com/DanielEduardoBarba/Home_Base.git");
    expect(script).toContain("development_grok");
    expect(script).toContain("ls-remote");
    expect(script).toContain("core.hooksPath=/dev/null");
    expect(script).toContain("git -c core.hooksPath=/dev/null clone --branch");
    expect(script).not.toContain(join(root, "homebase-proj"));
    expect(script).toMatch(/only development_grok may be deployed/);
    expect(() => sd.assertGithubOriginUrl("https://example.com/not-github.git")).toThrow(/Home_Base/);
    expect(() => sd.renderSelfDeployHelper("/tmp/local-checkout")).toThrow(/Home_Base/);
    expect(() =>
      sd.assertGithubOriginUrl("https://github.com/someone-else/Other_Repo.git"),
    ).toThrow(/Home_Base/);
    expect(sd.assertGithubOriginUrl("https://github.com/DanielEduardoBarba/Home_Base.git")).toBe(
      sd.HOMEBASE_DEPLOY_ORIGIN,
    );
    expect(script).toContain(sd.HOMEBASE_DEPLOY_ORIGIN);
    expect(script).toContain("GIT_CONFIG_GLOBAL=/dev/null");
    expect(script).toContain("/usr/bin/git");
    expect(script).toContain("chown -hR root:root");
    expect(script).toContain("! -type l -perm /022");
    expect(script).toContain("export symlink escapes the verified tree");
  });

  test("export check accepts a root-owned symlink and refuses a group-writable file", () => {
    const script = sd.renderSelfDeployHelper("https://github.com/DanielEduardoBarba/Home_Base.git");
    expect(script).toContain("! -type l -perm /022");
    const src = mkdtempSync(join(tmpdir(), "hb-export-check-"));
    const repo = join(src, "repo");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(join(repo, "scripts", "build-homevisitor.sh"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync("build-homevisitor.sh", join(repo, "scripts", "build-presence.sh"));
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" }).status === 0;
    expect(asRoot || sudoOk).toBe(true);
    const run = (cmd: string) =>
      asRoot
        ? spawnSync("/bin/bash", ["-lc", cmd], { encoding: "utf8" })
        : spawnSync("sudo", ["-n", "/bin/bash", "-lc", cmd], { encoding: "utf8" });
    try {
      const sealed = run(
        `/bin/chown -hR root:root ${JSON.stringify(src)} && /bin/chmod -R go-w ${JSON.stringify(src)}`,
      );
      expect(sealed.status).toBe(0);
      const linkMode = run(`/usr/bin/stat -c '%a' ${JSON.stringify(join(repo, "scripts", "build-presence.sh"))}`);
      expect(String(linkMode.stdout || "").trim()).toBe("777");
      const oldCheck = run(
        `/usr/bin/find ${JSON.stringify(src)} \\( ! -user root -o -perm /022 \\) -print -quit | /bin/grep -q .`,
      );
      expect(oldCheck.status).toBe(0);
      const fixed = run(
        `/usr/bin/find ${JSON.stringify(src)} \\( ! -user root -o \\( ! -type l -perm /022 \\) \\) -print -quit | /bin/grep -q .`,
      );
      expect(fixed.status).not.toBe(0);
      const linkOwner = run(`/usr/bin/stat -c '%u' ${JSON.stringify(join(repo, "scripts", "build-presence.sh"))}`);
      expect(String(linkOwner.stdout || "").trim()).toBe("0");
      const writable = run(`/bin/chmod g+w ${JSON.stringify(join(repo, "scripts", "build-homevisitor.sh"))}`);
      expect(writable.status).toBe(0);
      const refused = run(
        `/usr/bin/find ${JSON.stringify(src)} \\( ! -user root -o \\( ! -type l -perm /022 \\) \\) -print -quit | /bin/grep -q .`,
      );
      expect(refused.status).toBe(0);
    } finally {
      spawnSync("sudo", ["-n", "rm", "-rf", src], { encoding: "utf8" });
    }
  });

  test("boot reinstalls the helper when the gate is on, and fails closed", () => {
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" }).status === 0;
    expect(asRoot || sudoOk).toBe(true);
    const fixture = mkdtempSync(join(tmpdir(), "hb-boot-helper-"));
    const runtime = join(fixture, ".runtime");
    mkdirSync(runtime, { recursive: true });
    const child = `
      if (typeof process.getuid !== "function" || process.getuid() !== 0) process.exit(2);
      const sd = await import(${JSON.stringify(join(import.meta.dir, "../../src/self_deploy.ts"))});
      const { writeFileSync, readFileSync, rmSync, mkdirSync } = await import("node:fs");
      sd.setSelfDeployEnabled(true);
      const helper = sd.selfDeployHelperPath();
      writeFileSync(helper, "#!/bin/bash\\necho stale-helper\\n", { mode: 0o755 });
      sd.reinstallSelfDeployHelperOnBoot();
      const rewritten = readFileSync(helper, "utf8");
      const enabledAfterRewrite = sd.selfDeployEnabled();
      const sudoers = helper.replace(/homebase-self-deploy$/, "sudoers");
      rmSync(sudoers, { force: true });
      mkdirSync(sudoers, { recursive: true });
      sd.reinstallSelfDeployHelperOnBoot();
      console.log(JSON.stringify({
        rewritten: rewritten.includes("! -type l -perm /022") && !rewritten.includes("stale-helper"),
        enabledAfterRewrite,
        enabledAfterFailure: sd.selfDeployEnabled(),
      }));
    `;
    const ran = asRoot
      ? spawnSync(process.execPath, ["-e", child], {
          encoding: "utf8",
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            HOMEBASE_HOME: fixture,
            HOMEBASE_RUNTIME: runtime,
            HOMEBASE_PROJECTS: join(fixture, "projects.json"),
            HOMEBASE_SELF_DEPLOY_TEST: "1",
            HOMEBASE_SELF_DEPLOY_DIR: join(runtime, "self-deploy"),
            HOMEBASE_BOT_WORKSPACES_ROOT: join(fixture, "bot-workspaces"),
          },
        })
      : spawnSync(
          "sudo",
          [
            "-n",
            "env",
            `HOMEBASE_HOME=${fixture}`,
            `HOMEBASE_RUNTIME=${runtime}`,
            `HOMEBASE_PROJECTS=${join(fixture, "projects.json")}`,
            "HOMEBASE_SELF_DEPLOY_TEST=1",
            `HOMEBASE_SELF_DEPLOY_DIR=${join(runtime, "self-deploy")}`,
            `HOMEBASE_BOT_WORKSPACES_ROOT=${join(fixture, "bot-workspaces")}`,
            `PATH=${process.env.PATH || ""}`,
            process.execPath,
            "-e",
            child,
          ],
          { encoding: "utf8", cwd: join(import.meta.dir, "../..") },
        );
    try {
      expect(ran.status).toBe(0);
      const line = String(ran.stdout || "")
        .trim()
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .pop();
      const body = JSON.parse(String(line)) as {
        rewritten: boolean;
        enabledAfterRewrite: boolean;
        enabledAfterFailure: boolean;
      };
      expect(body.rewritten).toBe(true);
      expect(body.enabledAfterRewrite).toBe(true);
      expect(body.enabledAfterFailure).toBe(false);
    } finally {
      spawnSync("sudo", ["-n", "rm", "-rf", fixture], { encoding: "utf8" });
    }
    if (ran.status !== 0) throw new Error(`boot reinstall failed: ${ran.stderr || ran.stdout}`);
  });

  test("switch-off gate check refuses before any clone", () => {
    sd._installSelfDeployFixtureForTests();
    writeFileSync(join(sd.selfDeployDir(), "enabled"), "0\n");
    expect(() => sd.assertSelfDeployGateOpen()).toThrow(/switch is off/);
  });

  test("Files API refuses a symlink into the gate", () => {
    const project = homebaseProject();
    sd._installSelfDeployFixtureForTests();
    const link = join(project.path, "gate-link");
    symlinkSync(join(sd.selfDeployDir(), "enabled"), link);
    expect(() => files.readFile(project, link)).toThrow(/Permission denied|self-deploy|protected/);
    expect(() => files.writeFile(project, link, "1\n")).toThrow(/Permission denied|self-deploy|protected/);
  });

  test("Files API refuses dangling and chained symlinks into the gate", () => {
    const project = homebaseProject();
    sd._installSelfDeployFixtureForTests();
    const missing = join(sd.selfDeployDir(), "created-by-dangling");
    const dangling = join(project.path, "dangling-gate");
    symlinkSync(missing, dangling);
    expect(() => files.writeFile(project, dangling, "pwned\n")).toThrow(
      /Permission denied|self-deploy|protected|symlink/,
    );
    expect(existsSync(missing)).toBe(false);

    const relMissing = join(sd.selfDeployDir(), "created-by-relative");
    const relLink = join(project.path, "rel-dangling");
    symlinkSync(relative(project.path, relMissing), relLink);
    expect(files.resolveFsTarget(relLink)).toBe(relMissing);
    expect(() => files.writeFile(project, relLink, "pwned\n")).toThrow(
      /Permission denied|self-deploy|protected|symlink/,
    );
    expect(existsSync(relMissing)).toBe(false);

    const chainTarget = join(sd.selfDeployDir(), "created-by-chain");
    const mid = join(project.path, "chain-mid");
    const chain = join(project.path, "chain-head");
    symlinkSync(chainTarget, mid);
    symlinkSync(mid, chain);
    expect(() => files.writeFile(project, chain, "pwned\n")).toThrow(
      /Permission denied|self-deploy|protected|symlink/,
    );
    expect(existsSync(chainTarget)).toBe(false);

    expect(() =>
      files.uploadFile(project, project.path, "dangling-gate", new TextEncoder().encode("pwned\n"), {
        overwrite: true,
      }),
    ).toThrow(/Permission denied|self-deploy|protected|symlink/);
    expect(existsSync(missing)).toBe(false);

    expect(() => files.createEntry(project, join(project.path, "dangling-gate"), "file")).toThrow(
      /Permission denied|self-deploy|protected|symlink|exists/,
    );
    expect(existsSync(missing)).toBe(false);

    expect(() => files.writeFile(project, join(sd.selfDeployDir(), "not-yet-created"), "x\n")).toThrow(
      /Permission denied|self-deploy|protected/,
    );
    expect(() => files.writeFile(project, "/etc/sudoers.d/homebase-self-deploy-new", "x\n")).toThrow(
      /Permission denied|self-deploy|protected/,
    );
    expect(() => files.writeFile(project, "/usr/share/homebased/homebase-self-deploy", "x\n")).toThrow(
      /Permission denied|self-deploy|protected/,
    );
  });

  test("MCP and Cursor cannot repoint homebase via preset expansion", async () => {
    const project = homebaseProject();
    const other = join(root, "other-homebase-path");
    mkdirSync(other, { recursive: true });
    for (const surface of ["mcp", "cursor"] as const) {
      const bag = tools.buildHomebaseTools("", false, {}, surface);
      const raw = await bag.homebase_project_upsert!.execute({
        preset: "homebase",
        path: other,
      });
      const body = JSON.parse(raw) as { ok?: boolean; error?: string };
      expect(body.ok).toBe(false);
      expect(String(body.error || "")).toMatch(/homebase/i);
      expect(loadProjects().get("homebase")?.path).toBe(project.path);
    }
  });

  test("gate directory is owner-only", () => {
    homebaseProject();
    sd._installSelfDeployFixtureForTests();
    const boundary = sd.selfDeployPermissionBoundary();
    expect(boundary.ok).toBe(true);
    expect(boundary.mode & 0o077).toBe(0);
    const gate = join(sd.selfDeployDir(), "enabled");
    expect(statSync(gate).mode & 0o077).toBe(0);
    // Manual production check (root homebased, seat uid 1000):
    //   sudo -u daniel cat /var/lib/homebased/.runtime/self-deploy/enabled
    // must fail with Permission denied. jwt_secret must also be root:root 0600.
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      expect(boundary.uid).toBe(0);
    }
  });

  test("MCP/bot callers cannot read, set, delete, or enable via tools", () => {
    const mcpTools = tools.buildHomebaseTools("", false, {}, "mcp");
    const cursor = tools.buildHomebaseTools("homebase", false, {}, "cursor");
    for (const bag of [mcpTools, cursor]) {
      expect(bag.homebase_self_deploy_set).toBeUndefined();
      expect(bag.homebase_self_deploy_enable).toBeUndefined();
      expect(bag.homebase_settings_set).toBeUndefined();
    }
    expect(mcpTools.homebase_self_deploy).toBeDefined();
    expect(tools.HUMAN_ONLY_CAPABILITIES.join(" ")).toMatch(/Self-deploy/);
  });

  test("authorize refuses when off", () => {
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
  });

  test("authorize allows when on, and the command is the helper not a password", () => {
    homebaseProject();
    sd._installSelfDeployFixtureForTests();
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
    expect(sd.canAutoSelfDeploy()).toBe(true);
    const cmd = sd.selfDeployCommand().join(" ");
    expect(cmd).toContain("sudo");
    expect(cmd).toContain("homebase-self-deploy");
    expect(cmd).not.toContain(DUMMY_SUDO);
    expect(JSON.stringify(sd.selfDeployStatus())).not.toContain(DUMMY_SUDO);
  });

  test("turning the switch off removes the privilege immediately", () => {
    homebaseProject();
    sd._installSelfDeployFixtureForTests();
    expect(sd.canAutoSelfDeploy()).toBe(true);
    sd.setSelfDeployEnabled(false);
    expect(sd.canAutoSelfDeploy()).toBe(false);
    expect(sd.selfDeployPrivilegeInstalled()).toBe(false);
    expect(sd.selfDeployEnabled()).toBe(false);
  });

  test("helper refuses when the switch is off, and a seat shell cannot read the gate", () => {
    homebaseProject();
    sd._installSelfDeployFixtureForTests();
    const helper = sd.selfDeployHelperPath();
    writeFileSync(helper, sd.renderSelfDeployHelper("https://github.com/DanielEduardoBarba/Home_Base.git"), {
      mode: 0o755,
    });
    writeFileSync(join(sd.selfDeployDir(), "enabled"), "0\n");
    const ran = spawnSync("/bin/bash", [helper], {
      encoding: "utf8",
      env: { ...process.env, HOMEBASE_SELF_DEPLOY_HELPER_DRY: "1" },
    });
    expect(ran.status).not.toBe(0);
    expect(String(ran.stderr || "") + String(ran.stdout || "")).toMatch(/self-deploy switch is off/);
    expect(String(ran.stdout || "")).not.toContain(DUMMY_SUDO);
    writeFileSync(join(sd.selfDeployDir(), "enabled"), "1\n");
    const open = spawnSync("/bin/bash", [helper], {
      encoding: "utf8",
      env: { ...process.env, HOMEBASE_SELF_DEPLOY_HELPER_DRY: "1" },
    });
    expect(open.status).not.toBe(0);
    expect(String(open.stderr || "")).toMatch(/dry run stops before clone/);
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

  test("MCP homebase_self_deploy can proceed when on, without exposing a password", async () => {
    homebaseProject();
    sd._installSelfDeployFixtureForTests();
    const mcpTools = tools.buildMcpTools();
    const raw = await mcpTools.homebase_self_deploy!.execute({});
    expect(raw).not.toContain(DUMMY_SUDO);
    expect(raw).not.toMatch(/self_deploy\.pass|BEGIN/);
    const auditPath = join(sd.selfDeployDir(), "audit.jsonl");
    const audit = existsSync(auditPath) ? readFileSync(auditPath, "utf8") : "";
    expect(audit).toMatch(/allowed|started/);
    expect(audit).not.toContain(DUMMY_SUDO);
  });

  test("Files API cannot read the gate directory", () => {
    homebaseProject();
    sd._installSelfDeployFixtureForTests();
    const project = homebaseProject();
    expect(() => files.readFile(project, join(sd.selfDeployDir(), "enabled"))).toThrow(
      /Permission denied|self-deploy/,
    );
  });

  test("hooks deny reading the gate and unattended build.sh --deploy", () => {
    const deny = sd.decideSelfDeployHook({
      event: "preToolUse",
      tool: "Read",
      command: "",
      payload: { tool_name: "Read", path: "/var/lib/homebased-self-deploy/enabled" },
      unattended: true,
    });
    expect(deny?.permission).toBe("deny");
    const deploy = sd.decideSelfDeployHook({
      event: "beforeShellExecution",
      tool: "Shell",
      command: "./build.sh --deploy",
      payload: { command: "./build.sh --deploy" },
      unattended: true,
    });
    expect(deploy?.permission).toBe("deny");
  });

  test("editing the gate file is denied for bots", () => {
    const deny = sd.decideSelfDeployHook({
      event: "beforeShellExecution",
      tool: "Shell",
      command: "echo 1 > /var/lib/homebased-self-deploy/enabled",
      payload: { command: "echo 1 > /var/lib/homebased-self-deploy/enabled" },
      unattended: true,
    });
    expect(deny?.permission).toBe("deny");
  });
});

describe("self-deploy GUI vs MCP HTTP", () => {
  test("GUI can see on/off and remove privilege; MCP token cannot", async () => {
    homebaseProject();
    const session = await loginSession();
    const get1 = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        headers: { cookie: session.cookie },
      }),
    );
    expect(get1.status).toBe(200);
    const empty = (await get1.json()) as { enabled: boolean; privilegeInstalled: boolean };
    expect(empty.enabled).toBe(false);
    expect(empty.privilegeInstalled).toBe(false);

    const on = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        method: "POST",
        headers: {
          cookie: session.cookie,
          "content-type": "application/json",
          "X-CSRF-Token": session.csrf,
        },
        body: JSON.stringify({ enabled: true, ownerPassword: OWNER }),
      }),
    );
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      expect(on.status).toBe(409);
      const refused = (await on.json()) as { message?: string; detail?: { message?: string } };
      const text = JSON.stringify(refused);
      expect(text).toMatch(/root/i);
      expect(sd.selfDeployEnabled()).toBe(false);
    } else {
      expect(on.status).toBe(200);
      const saved = (await on.json()) as Record<string, unknown>;
      expect(saved.enabled).toBe(true);
      expect(saved.privilegeInstalled).toBe(true);
      expect(JSON.stringify(saved)).not.toContain(DUMMY_SUDO);
    }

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
        body: JSON.stringify({ enabled: true, ownerPassword: OWNER }),
      }),
    );
    expect(mcpPost.status).toBe(403);

    const mcpDel = await app.request(
      new Request("http://127.0.0.1/api/self-deploy/privilege", {
        method: "DELETE",
        headers: { authorization: `Bearer ${minted.token}` },
      }),
    );
    expect(mcpDel.status).toBe(403);

    const del = await app.request(
      new Request("http://127.0.0.1/api/self-deploy/privilege", {
        method: "DELETE",
        headers: {
          cookie: session.cookie,
          "X-CSRF-Token": session.csrf,
        },
      }),
    );
    expect(del.status).toBe(200);
    const after = (await del.json()) as { enabled: boolean; privilegeInstalled: boolean };
    expect(after.enabled).toBe(false);
    expect(after.privilegeInstalled).toBe(false);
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
    expect(bad.status).toBe(403);
    const badBody = (await bad.json()) as { detail?: { code?: string; message?: string } };
    expect(badBody.detail?.code).toBe("bad_password");
    expect(badBody.detail?.message).toBe("Invalid password");
    expect(sd.selfDeployEnabled()).toBe(false);

    const missing = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        method: "POST",
        headers: {
          cookie: session.cookie,
          "content-type": "application/json",
          "X-CSRF-Token": session.csrf,
        },
        body: JSON.stringify({ enabled: true }),
      }),
    );
    expect(missing.status).toBe(403);
    const missingBody = (await missing.json()) as { detail?: { code?: string } };
    expect(missingBody.detail?.code).toBe("bad_password");
  });

  test("correct owner password enables self-deploy when this process is root", async () => {
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" }).status === 0;
    expect(asRoot || sudoOk).toBe(true);
    if (!asRoot) {
      const fixture = mkdtempSync(join(tmpdir(), "hb-self-deploy-root-"));
      const runtime = join(fixture, ".runtime");
      mkdirSync(runtime, { recursive: true });
      const script = `
        if (typeof process.getuid !== "function" || process.getuid() !== 0) process.exit(2);
        const auth = await import(${JSON.stringify(join(import.meta.dir, "../../src/auth.ts"))});
        const cookies = await import(${JSON.stringify(join(import.meta.dir, "../../src/session_cookie.ts"))});
        const { app } = await import(${JSON.stringify(join(import.meta.dir, "../../src/app.ts"))});
        const sd = await import(${JSON.stringify(join(import.meta.dir, "../../src/self_deploy.ts"))});
        const { upsertProjectFromInput } = await import(${JSON.stringify(join(import.meta.dir, "../../src/config.ts"))});
        const { mkdirSync, writeFileSync } = await import("node:fs");
        const { join } = await import("node:path");
        const proj = join(${JSON.stringify(fixture)}, "homebase-proj");
        mkdirSync(proj, { recursive: true });
        writeFileSync(join(proj, "build.sh"), "#!/bin/sh\\necho deploy-stub\\n", { mode: 0o755 });
        upsertProjectFromInput({ id: "homebase", name: "Home Base", path: proj, actions: [] });
        auth.bootstrapPassword(${JSON.stringify(OWNER)});
        const login = await app.request(new Request("http://127.0.0.1/api/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password: ${JSON.stringify(OWNER)} }),
        }));
        const setCookie = login.headers.getSetCookie?.() || [];
        const cookie = setCookie.map((l) => l.split(";")[0]).filter(Boolean).join("; ");
        const body = await login.json();
        const csrfLine = setCookie.find((l) => l.toLowerCase().startsWith(cookies.CSRF_COOKIE.toLowerCase() + "="));
        const csrf = body.csrfToken || (csrfLine ? decodeURIComponent(csrfLine.split("=")[1].split(";")[0]) : "");
        const on = await app.request(new Request("http://127.0.0.1/api/self-deploy", {
          method: "POST",
          headers: { cookie, "content-type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify({ enabled: true, ownerPassword: ${JSON.stringify(OWNER)} }),
        }));
        const payload = await on.json();
        console.log(JSON.stringify({ status: on.status, enabled: payload.enabled, privilegeInstalled: payload.privilegeInstalled, gate: sd.selfDeployEnabled() }));
        try { sd.setSelfDeployEnabled(false); } catch {}
      `;
      const ran = spawnSync(
        "sudo",
        [
          "-n",
          "env",
          `HOMEBASE_HOME=${fixture}`,
          `HOMEBASE_RUNTIME=${runtime}`,
          `HOMEBASE_PROJECTS=${join(fixture, "projects.json")}`,
          "HOMEBASE_SELF_DEPLOY_TEST=1",
          `HOMEBASE_SELF_DEPLOY_DIR=${join(runtime, "self-deploy")}`,
          `HOMEBASE_BOT_WORKSPACES_ROOT=${join(fixture, "bot-workspaces")}`,
          `PATH=${process.env.PATH || ""}`,
          process.execPath,
          "-e",
          script,
        ],
        { encoding: "utf8", cwd: join(import.meta.dir, "../..") },
      );
      try {
        expect(ran.status).toBe(0);
        const line = String(ran.stdout || "")
          .trim()
          .split("\n")
          .filter((l) => l.startsWith("{"))
          .pop();
        const body = JSON.parse(String(line)) as {
          status: number;
          enabled: boolean;
          privilegeInstalled: boolean;
          gate: boolean;
        };
        expect(body.status).toBe(200);
        expect(body.enabled).toBe(true);
        expect(body.privilegeInstalled).toBe(true);
        expect(body.gate).toBe(true);
      } finally {
        spawnSync("sudo", ["-n", "rm", "-rf", fixture], { encoding: "utf8" });
      }
      if (ran.status !== 0) throw new Error(`root enable failed: ${ran.stderr || ran.stdout}`);
      return;
    }
    homebaseProject();
    const session = await loginSession();
    const on = await app.request(
      new Request("http://127.0.0.1/api/self-deploy", {
        method: "POST",
        headers: {
          cookie: session.cookie,
          "content-type": "application/json",
          "X-CSRF-Token": session.csrf,
        },
        body: JSON.stringify({ enabled: true, ownerPassword: OWNER }),
      }),
    );
    expect(on.status).toBe(200);
    const saved = (await on.json()) as { enabled: boolean; privilegeInstalled: boolean };
    expect(saved.enabled).toBe(true);
    expect(saved.privilegeInstalled).toBe(true);
    sd.setSelfDeployEnabled(false);
  }, 20000);

  test("GET status and seal leave the runtime ACL mask intact", () => {
    mkdirSync(RUNTIME_DIR, { recursive: true });
    chmodSync(RUNTIME_DIR, 0o710);
    const user = process.env.USER || "ubuntu";
    spawnSync("setfacl", ["-m", `u:${user}:--x`, RUNTIME_DIR], { encoding: "utf8" });
    spawnSync("setfacl", ["-m", "m::x", RUNTIME_DIR], { encoding: "utf8" });
    const beforeMode = statSync(RUNTIME_DIR).mode & 0o777;
    const beforeAcl = String(spawnSync("getfacl", ["-pn", RUNTIME_DIR], { encoding: "utf8" }).stdout || "");
    expect(beforeAcl).toMatch(/mask::/);
    expect(beforeAcl).not.toMatch(/mask::---/);
    sd.selfDeployStatus();
    sd.sealGuiSessionSecrets();
    sd.preserveRuntimeDirAccess();
    const afterMode = statSync(RUNTIME_DIR).mode & 0o777;
    expect(afterMode).toBe(beforeMode);
    expect(afterMode).not.toBe(0o700);
    const afterAcl = String(spawnSync("getfacl", ["-pn", RUNTIME_DIR], { encoding: "utf8" }).stdout || "");
    expect(afterAcl).not.toMatch(/mask::---/);
    expect(afterAcl).toMatch(/mask::/);
  });

  test("root seal reclaims runtime ownership and keeps the ACL mask", () => {
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" }).status === 0;
    expect(asRoot || sudoOk).toBe(true);

    const fixture = mkdtempSync(join(tmpdir(), "hb-seal-root-"));
    const runtime = join(fixture, ".runtime");
    mkdirSync(runtime, { recursive: true });
    const jwt = join(runtime, "jwt_secret");
    const authFile = join(runtime, "auth.json");
    writeFileSync(jwt, "test-jwt-secret-not-real\n", { mode: 0o644 });
    writeFileSync(authFile, "{}\n", { mode: 0o644 });
    chmodSync(runtime, 0o710);
    const user = process.env.USER || "ubuntu";
    expect(spawnSync("setfacl", ["-m", `u:${user}:--x`, runtime], { encoding: "utf8" }).status).toBe(0);
    expect(spawnSync("setfacl", ["-m", "m::x", runtime], { encoding: "utf8" }).status).toBe(0);
    expect(statSync(runtime).uid).not.toBe(0);
    const beforeAcl = String(spawnSync("getfacl", ["-pn", runtime], { encoding: "utf8" }).stdout || "");
    expect(beforeAcl).toMatch(/mask::/);
    expect(beforeAcl).not.toMatch(/mask::---/);

    const bun = process.execPath;
    const script = `
      if (typeof process.getuid !== "function" || process.getuid() !== 0) {
        console.error("seal subprocess is not root");
        process.exit(2);
      }
      const { RUNTIME_DIR, JWT_SECRET_PATH, AUTH_PATH } = await import(${JSON.stringify(join(import.meta.dir, "../../src/config.ts"))});
      const sd = await import(${JSON.stringify(join(import.meta.dir, "../../src/self_deploy.ts"))});
      sd.sealGuiSessionSecrets();
      const { statSync } = await import("node:fs");
      const { spawnSync } = await import("node:child_process");
      const dir = statSync(RUNTIME_DIR);
      const jwtSt = statSync(JWT_SECRET_PATH);
      const authSt = statSync(AUTH_PATH);
      const acl = String(spawnSync("getfacl", ["-pn", RUNTIME_DIR], { encoding: "utf8" }).stdout || "");
      console.log(JSON.stringify({
        dirUid: dir.uid,
        dirGid: dir.gid,
        dirMode: dir.mode & 0o777,
        jwtUid: jwtSt.uid,
        jwtMode: jwtSt.mode & 0o777,
        authUid: authSt.uid,
        authMode: authSt.mode & 0o777,
        acl,
      }));
    `;
    const env = {
      ...process.env,
      HOMEBASE_HOME: fixture,
      HOMEBASE_RUNTIME: runtime,
      HOMEBASE_PROJECTS: join(fixture, "projects.json"),
      HOMEBASE_SELF_DEPLOY_TEST: "1",
      HOMEBASE_BOT_WORKSPACES_ROOT: join(fixture, "bot-workspaces"),
    };
    const ran = asRoot
      ? spawnSync(bun, ["-e", script], { encoding: "utf8", env, cwd: join(import.meta.dir, "../..") })
      : spawnSync("sudo", ["-n", "env", `HOMEBASE_HOME=${fixture}`, `HOMEBASE_RUNTIME=${runtime}`, `HOMEBASE_PROJECTS=${join(fixture, "projects.json")}`, "HOMEBASE_SELF_DEPLOY_TEST=1", `HOMEBASE_BOT_WORKSPACES_ROOT=${join(fixture, "bot-workspaces")}`, `PATH=${process.env.PATH || ""}`, bun, "-e", script], {
          encoding: "utf8",
          cwd: join(import.meta.dir, "../.."),
        });
    try {
      expect(ran.status).toBe(0);
      const line = String(ran.stdout || "")
        .trim()
        .split("\n")
        .filter((l) => l.startsWith("{"))
        .pop();
      expect(line).toBeTruthy();
      const body = JSON.parse(String(line)) as {
        dirUid: number;
        dirGid: number;
        jwtUid: number;
        jwtMode: number;
        authUid: number;
        authMode: number;
        acl: string;
      };
      expect(body.dirUid).toBe(0);
      expect(body.dirGid).toBe(0);
      expect(body.jwtUid).toBe(0);
      expect(body.jwtMode).toBe(0o600);
      expect(body.authUid).toBe(0);
      expect(body.authMode).toBe(0o600);
      expect(body.acl).toMatch(/mask::/);
      expect(body.acl).not.toMatch(/mask::---/);
    } finally {
      spawnSync("sudo", ["-n", "rm", "-rf", fixture], { encoding: "utf8" });
    }
    if (ran.status !== 0) {
      throw new Error(`root seal failed: ${ran.stderr || ran.stdout}`);
    }
  });

  test("status log reader returns redacted self-deploy lines", () => {
    const dir = sd.selfDeployDir();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "last-deploy.json"), JSON.stringify({ kind: "self-deploy", exitCode: 1, step: "build password=step-secret", version: "1.29.70 ghp_abcdefghijklmnopqrstuvwxyz", reason: "trusted toolchain missing" }));
    writeFileSync(join(dir, "last-deploy.log"), "starting\npassword=super-secret-value\nghp_abcdefghijklmnopqrstuvwxyz\n");
    const log = sd.readSelfDeployLog(200);
    expect(log.kind).toBe("self-deploy");
    expect(log.exitCode).toBe(1);
    expect(log.step).not.toContain("step-secret");
    expect(log.version).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
    expect(log.lines.join("\n")).not.toContain("super-secret-value");
    expect(log.lines.join("\n")).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
  });

  test("jwt secret stays owner-only when this process can seal it", () => {
    if (!existsSync(JWT_SECRET_PATH)) {
      writeFileSync(JWT_SECRET_PATH, "test-jwt-secret-not-real\n", { mode: 0o600 });
    }
    expect(existsSync(JWT_SECRET_PATH)).toBe(true);
    sd.sealGuiSessionSecrets();
    const st = statSync(JWT_SECRET_PATH);
    expect(st.mode & 0o777).toBe(0o600);
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      expect(st.uid).toBe(0);
    }
  });

  test("helper exports HOMEBASE_SELF_DEPLOY_SEAT_USER from seat user and refuses root", () => {
    const script = sd.renderSelfDeployHelper(sd.HOMEBASE_DEPLOY_ORIGIN, "alice");
    expect(script).toContain('SEAT_USER="alice"');
    expect(script).toContain('getent passwd "$SEAT_USER"');
    expect(script).toContain("export HOMEBASE_SELF_DEPLOY=1");
    expect(script).toContain('export HOMEBASE_SELF_DEPLOY_SEAT_USER="$SEAT_USER"');
    expect(() => sd.renderSelfDeployHelper(sd.HOMEBASE_DEPLOY_ORIGIN, "root")).toThrow(/seat user/);
  });

  test("self-deploy drops build phase to seat user with clean env and stages root-owned dist without trusted toolchain", () => {
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" }).status === 0;
    expect(asRoot || sudoOk).toBe(true);
    const { detectSeatUser } = require("../../src/shell_env") as typeof import("../../src/shell_env");
    const seat = detectSeatUser();
    expect(seat.uid).toBeGreaterThan(0);

    const work = mkdtempSync(join(tmpdir(), "hb-seat-build-test-"));
    const gateDir = join(work, "self-deploy");
    const repoDir = join(gateDir, "src", "repo");
    const probeFile = join(work, "seat-probe.json");
    const realBuildSh = join(import.meta.dir, "../../../build.sh");
    const realToolchainSh = join(import.meta.dir, "../../../scripts/hb-deploy-toolchain.sh");
    const runnerScript = [
      "set -euo pipefail",
      `mkdir -p "${gateDir}/src/repo/scripts"`,
      `chown root:root "${gateDir}" && chmod 700 "${gateDir}"`,
      `cp "${realToolchainSh}" "${repoDir}/scripts/hb-deploy-toolchain.sh"`,
      `cat > "${repoDir}/build.sh" <<'MINI'`,
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'if [[ "${1:-}" == "--bin" ]]; then',
      `  /usr/bin/python3 -c 'import json,os,shutil,sys; open(sys.argv[1],"w").write(json.dumps({"uid":os.getuid(),"user":os.environ.get("USER"),"home":os.environ.get("HOME"),"path":os.environ.get("PATH"),"leak":os.environ.get("ROOT_LEAK_CANARY",""),"sd":os.environ.get("HOMEBASE_SELF_DEPLOY",""),"bun":shutil.which("bun"),"node":shutil.which("node"),"npm":shutil.which("npm")}))' "${probeFile}"`,
      "  mkdir -p dist/web/dist",
      '  printf "#!/bin/sh\\nexit 0\\n" > dist/homebase',
      "  chmod 755 dist/homebase",
      '  printf "<html>ok</html>\\n" > dist/web/dist/index.html',
      "  exit 0",
      "fi",
      "exit 1",
      "MINI",
      `chmod 755 "${repoDir}/build.sh"`,
      `chmod 777 "${work}"`,
      `chown -R root:root "${gateDir}/src"`,
      `ROOT="${repoDir}"`,
      "HOMEBASE_SELF_DEPLOY=1",
      "HOMEBASE_SELF_DEPLOY_TEST=1",
      `HOMEBASE_SELF_DEPLOY_DIR="${gateDir}"`,
      `HOMEBASE_SELF_DEPLOY_SEAT_USER="${seat.name}"`,
      'ROOT_LEAK_CANARY="root-secret-do-not-leak"',
      "export ROOT HOMEBASE_SELF_DEPLOY HOMEBASE_SELF_DEPLOY_TEST HOMEBASE_SELF_DEPLOY_DIR HOMEBASE_SELF_DEPLOY_SEAT_USER ROOT_LEAK_CANARY",
      `source "${realToolchainSh}"`,
      `eval "$(sed -n '/^resolve_self_deploy_seat_user()/,/^# Schedule deploy outside/p' "${realBuildSh}" | sed '$d')"`,
      "HB_SEAT_BUILD_DIR=''",
      "HB_FAIL_DETAIL=''",
      "run_self_deploy_seat_build",
      `echo "DIST_UID=$(stat -c %u "${repoDir}/dist/homebase")"`,
      `echo "GATE_MODE=$(stat -c %u:%a "${gateDir}")"`,
    ].join("\n");

    const ran = asRoot
      ? spawnSync("/bin/bash", ["-c", runnerScript], { encoding: "utf8" })
      : spawnSync("sudo", ["-n", "/bin/bash", "-c", runnerScript], { encoding: "utf8" });
    try {
      expect(ran.status).toBe(0);
      expect(ran.stdout).toContain("DIST_UID=0");
      expect(ran.stdout).toContain("GATE_MODE=0:700");
      const probe = JSON.parse(readFileSync(probeFile, "utf8")) as {
        uid: number;
        user: string;
        home: string;
        path: string;
        leak: string;
        sd: string;
        bun: string | null;
        node: string | null;
        npm: string | null;
      };
      expect(probe.uid).toBe(seat.uid);
      expect(probe.user).toBe(seat.name);
      expect(probe.home).toBe(seat.home);
      expect(probe.leak).toBe("");
      expect(probe.sd).toBe("");
      expect(probe.bun).toBeTruthy();
      expect(probe.node).toBeTruthy();
      expect(probe.npm).toBeTruthy();
    } finally {
      spawnSync("sudo", ["-n", "rm", "-rf", work], { encoding: "utf8" });
    }
  });

  test("schedule_detached_deploy works without trusted toolchain and passes seat user", () => {
    const asRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const sudoOk = spawnSync("sudo", ["-n", "true"], { encoding: "utf8" }).status === 0;
    expect(asRoot || sudoOk).toBe(true);
    const { detectSeatUser } = require("../../src/shell_env") as typeof import("../../src/shell_env");
    const seat = detectSeatUser();

    const work = mkdtempSync(join(tmpdir(), "hb-detached-test-"));
    const gateDir = join(work, "self-deploy");
    const stubBin = join(work, "bin");
    const stubLog = join(work, "systemd-run.log");
    const realBuildSh = join(import.meta.dir, "../../../build.sh");
    const realToolchainSh = join(import.meta.dir, "../../../scripts/hb-deploy-toolchain.sh");
    const runnerScript = [
      "set -euo pipefail",
      `mkdir -p "${gateDir}/src/repo" "${stubBin}"`,
      `chown root:root "${gateDir}" && chmod 700 "${gateDir}"`,
      `cat > "${stubBin}/systemd-run" <<'STUB'`,
      "#!/usr/bin/env bash",
      `echo "UID=$(id -u) ARGS=$*" > "${stubLog}"`,
      "exit 0",
      "STUB",
      `chmod 755 "${stubBin}/systemd-run"`,
      `PATH="${stubBin}:/usr/sbin:/usr/bin:/sbin:/bin"`,
      `ROOT="${gateDir}/src/repo"`,
      "HOMEBASE_SELF_DEPLOY=1",
      "HOMEBASE_SELF_DEPLOY_TEST=1",
      `HOMEBASE_SELF_DEPLOY_DIR="${gateDir}"`,
      `HOMEBASE_SELF_DEPLOY_SEAT_USER="${seat.name}"`,
      "PROD_PORT=8080",
      "export PATH ROOT HOMEBASE_SELF_DEPLOY HOMEBASE_SELF_DEPLOY_TEST HOMEBASE_SELF_DEPLOY_DIR HOMEBASE_SELF_DEPLOY_SEAT_USER PROD_PORT",
      `source "${realToolchainSh}"`,
      `eval "$(sed -n '/^resolve_self_deploy_seat_user()/,/^# Restart via transient timer/p' "${realBuildSh}" | sed '$d')"`,
      "ensure_priv_session() { PRIV_MODE=root; }",
      "write_deploy_progress() { :; }",
      'run_priv() { "$@"; }',
      "schedule_detached_deploy",
      `echo "GATE_MODE=$(stat -c %u:%a "${gateDir}")"`,
      `echo "LOG_MODE=$(stat -c %u:%a "${gateDir}/last-deploy.log")"`,
    ].join("\n");

    const ran = asRoot
      ? spawnSync("/bin/bash", ["-c", runnerScript], { encoding: "utf8" })
      : spawnSync("sudo", ["-n", "/bin/bash", "-c", runnerScript], { encoding: "utf8" });
    try {
      expect(ran.status).toBe(0);
      expect(ran.stderr).not.toContain("trusted toolchain missing");
      expect(ran.stdout).toContain("GATE_MODE=0:700");
      expect(ran.stdout).toContain("LOG_MODE=0:600");
      const logged = readFileSync(stubLog, "utf8");
      expect(logged).toContain("UID=0");
      expect(logged).toContain("HOMEBASE_SELF_DEPLOY=1");
      expect(logged).toContain("HOMEBASE_DETACHED_DEPLOY=1");
      expect(logged).toContain(`HOMEBASE_SELF_DEPLOY_SEAT_USER=${seat.name}`);
    } finally {
      spawnSync("sudo", ["-n", "rm", "-rf", work], { encoding: "utf8" });
    }
  });
});
