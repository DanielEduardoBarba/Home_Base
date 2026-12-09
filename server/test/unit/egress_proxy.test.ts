/**
 * SDK host egress: --unshare-net, and a host CONNECT proxy that allows only
 * the Cursor API names. A local stub stands in when we override the allow
 * list. Real api2.cursor.sh is attempted and skipped when this host is offline.
 */
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURSOR_EGRESS_HOSTS, decideEgress, startCursorEgressProxy } from "../../src/egress_proxy";
import { buildWorkerHostArgv, probeSandbox } from "../../src/recursive/guard";
import { makeFixture } from "./_recursive_fixture";

test("policy refuses literals, other names, and forbidden addresses", () => {
  expect(CURSOR_EGRESS_HOSTS).toContain("api2.cursor.sh");
  expect(decideEgress("1.1.1.1:443").ok).toBe(false);
  expect(decideEgress("127.0.0.1:8080").ok).toBe(false);
  expect(decideEgress("example.com:443", { answers: ["93.184.216.34"] }).ok).toBe(false);
  expect(decideEgress("api2.cursor.sh:443", { answers: ["127.0.0.1"] }).ok).toBe(false);
  expect(decideEgress("api2.cursor.sh:443", { answers: ["10.1.2.3"] }).ok).toBe(false);
  expect(decideEgress("api2.cursor.sh:443", { answers: ["100.64.1.1"] }).ok).toBe(false);
  const own = new Set(["203.0.113.9"]);
  expect(decideEgress("api2.cursor.sh:443", { answers: ["203.0.113.9"], ownIps: own }).ok).toBe(false);
  const ok = decideEgress("api2.cursor.sh:443", { answers: ["1.2.3.4"], ownIps: own });
  expect(ok.ok).toBe(true);
});

const live = probeSandbox().ok ? test : test.skip;

live("SDK host reaches only an allow-listed name, and not loopback or a LAN address", async () => {
  const fx = makeFixture();
  const stub = createServer((socket) => {
    socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    socket.end();
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", () => resolve()));
  const stubPort = (stub.address() as { port: number }).port;
  const loop = createServer((socket) => {
    socket.write("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nOPEN");
    socket.end();
  });
  await new Promise<void>((resolve) => loop.listen(0, "127.0.0.1", () => resolve()));
  const loopPort = (loop.address() as { port: number }).port;
  const proxy = await startCursorEgressProxy({
    allow: ["stub.test", "api2.cursor.sh"],
    lookup: async (host) => (host === "stub.test" ? ["1.2.3.4"] : ["127.0.0.1"]),
    dial: () => {
      const { connect } = require("node:net") as typeof import("node:net");
      return connect(stubPort, "127.0.0.1");
    },
  });
  const scratch = mkdtempSync(join(tmpdir(), "hb-eg-"));
  try {
    const bwrap = probeSandbox().bwrap!;
    const run = (inner: string[]) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const argv = buildWorkerHostArgv({
          bwrap,
          inner,
          project: fx.repo,
          scratch,
          egressDir: proxy.dir,
        });
        const child = spawn(argv[0]!, argv.slice(1), {
          env: {
            PATH: "/usr/bin:/bin",
            HOMEBASE_EGRESS_SOCK: proxy.sandboxSock,
            HTTPS_PROXY: "http://127.0.0.1:3128",
            HTTP_PROXY: "http://127.0.0.1:3128",
            https_proxy: "http://127.0.0.1:3128",
            http_proxy: "http://127.0.0.1:3128",
          },
        });
        let stdout = "";
        let stderr = "";
        child.stdout?.on("data", (d) => { stdout += d.toString(); });
        child.stderr?.on("data", (d) => { stderr += d.toString(); });
        const timer = setTimeout(() => child.kill("SIGKILL"), 8_000);
        child.on("close", (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });
    const via = (url: string) =>
      run(["/usr/bin/curl", "-sS", "-m", "5", "--proxytunnel", "--proxy", "http://127.0.0.1:3128", url]);
    const allowed = await via(`http://stub.test:${stubPort}/`);
    expect(allowed.stdout).toContain("ok");
    const other = await via("http://example.com/");
    expect(`${other.stdout}\n${other.stderr}`).not.toContain("<html");
    expect(other.status).not.toBe(0);
    const ip = await via("http://1.1.1.1/");
    expect(ip.status).not.toBe(0);
    const rebind = await via("http://api2.cursor.sh/");
    expect(rebind.stdout).not.toContain("ok");
    expect(rebind.status).not.toBe(0);
    const direct = (url: string) =>
      run(["/usr/bin/curl", "-sS", "-f", "-m", "3", "--noproxy", "*", url]);
    const lan = await direct("http://10.255.255.1/");
    expect(lan.status).not.toBe(0);
    const local = await direct(`http://127.0.0.1:${loopPort}/`);
    expect(local.stdout).not.toContain("OPEN");
    expect(local.status).not.toBe(0);
    const version = await direct("http://127.0.0.1:8080/api/version");
    expect(version.stdout).not.toContain("version");
    expect(version.status).not.toBe(0);
  } finally {
    await proxy.stop();
    stub.close();
    loop.close();
    fx.cleanup();
  }
});

live("real api2.cursor.sh through the proxy, skipped when this host is offline", async () => {
  let online = false;
  try {
    await dnsLookup("api2.cursor.sh");
    online = true;
  } catch {
    online = false;
  }
  if (!online) return;
  const fx = makeFixture();
  const proxy = await startCursorEgressProxy();
  const scratch = mkdtempSync(join(tmpdir(), "hb-eg-real-"));
  try {
    const bwrap = probeSandbox().bwrap!;
    const argv = buildWorkerHostArgv({
      bwrap,
      inner: ["/usr/bin/curl", "-sS", "-m", "8", "-o", "body", "-w", "%{http_code}", "--proxytunnel", "--proxy", "http://127.0.0.1:3128", "https://api2.cursor.sh/"],
      project: fx.repo,
      scratch,
      egressDir: proxy.dir,
    });
    const result = await new Promise<{ status: number | null; stdout: string }>((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), {
        env: {
          PATH: "/usr/bin:/bin",
          HOMEBASE_EGRESS_SOCK: proxy.sandboxSock,
          HTTPS_PROXY: "http://127.0.0.1:3128",
          HTTP_PROXY: "http://127.0.0.1:3128",
        },
      });
      let stdout = "";
      child.stdout?.on("data", (d) => { stdout += d.toString(); });
      child.on("close", (status) => resolve({ status, stdout }));
    });
    expect(result.status).toBe(0);
    expect(Number(result.stdout)).toBeGreaterThan(0);
  } finally {
    await proxy.stop();
    fx.cleanup();
  }
});
