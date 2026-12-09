/**
 * Runs inside the SDK sandbox (its own net namespace). Listens on
 * 127.0.0.1:3128 and splices each connection onto the host egress socket.
 * Then execs the real worker. curl and the SDK both use this listener
 * (HTTPS_PROXY, plus the Node http tunnel installed in the worker).
 */
import { spawn } from "node:child_process";
import { connect as netConnect, createServer } from "node:net";

const sock = process.env.HOMEBASE_EGRESS_SOCK || "";
const port = Number(process.env.HOMEBASE_EGRESS_PORT || "3128");

function serve(): Promise<void> {
  if (!sock) return Promise.resolve();
  const server = createServer((client) => {
    const upstream = netConnect(sock);
    const drop = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", drop);
    upstream.on("error", drop);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
}

const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const cmd = dash >= 0 ? argv.slice(dash + 1) : argv;
if (!cmd.length) {
  process.stderr.write("egress relay: missing command\n");
  process.exit(1);
}

await serve();
const child = spawn(cmd[0]!, cmd.slice(1), { stdio: "inherit", env: process.env });
child.on("exit", (code, signal) => {
  if (signal) process.exit(1);
  process.exit(code ?? 1);
});
child.on("error", () => process.exit(1));
