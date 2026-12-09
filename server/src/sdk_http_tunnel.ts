/**
 * @cursor/sdk 1.4.2 on Bun speaks HTTP/1.1 through node:https
 * (dist/esm/index.js, httpVersion "1.1" when Bun is detected). Bun's
 * node:https does not honor HTTPS_PROXY, so the worker installs this
 * tunnel before the SDK is imported. Shell tools still use HTTPS_PROXY,
 * which curl does honor. Both end at the same in-sandbox relay.
 */
import http from "node:http";
import https from "node:https";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import { URL } from "node:url";

let installed = false;

function proxyUrl(): URL | null {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function connectProxy(targetHost: string, targetPort: number, proxy: URL): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port || 80),
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers: { Host: `${targetHost}:${targetPort}` },
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`egress proxy refused ${targetHost}: ${res.statusCode}`));
        return;
      }
      resolve(socket);
    });
    req.on("error", reject);
    req.end();
  });
}

export function installSdkHttpTunnel(): void {
  if (installed) return;
  const proxy = proxyUrl();
  if (!proxy) return;
  installed = true;

  const origHttps = https.request.bind(https);
  const httpsRequest = ((options: https.RequestOptions | string | URL, ...rest: unknown[]) => {
    const opts: https.RequestOptions = typeof options === "string" || options instanceof URL
      ? { hostname: new URL(options as string | URL).hostname, port: 443, protocol: "https:" }
      : { ...options };
    const host = String(opts.hostname || opts.host || "");
    const port = Number(opts.port || 443);
    const agent = new https.Agent({
      createConnection: (_opts: unknown, cb: (err: Error | null, socket?: net.Socket) => void) => {
        connectProxy(host, port, proxy)
          .then((socket) => {
            const secure = tls.connect({
              socket,
              servername: String(opts.servername || host),
              ALPNProtocols: ["http/1.1"],
            });
            cb(null, secure);
          })
          .catch((err: Error) => cb(err));
      },
    } as https.AgentOptions);
    return (origHttps as (...args: unknown[]) => ReturnType<typeof https.request>)({ ...opts, agent }, ...rest);
  }) as typeof https.request;
  https.request = httpsRequest;
  https.get = ((options: https.RequestOptions | string | URL, ...rest: unknown[]) => {
    const req = (httpsRequest as (...args: unknown[]) => ReturnType<typeof https.request>)(options, ...rest);
    req.end();
    return req;
  }) as typeof https.get;

  const origHttp2 = http2.connect.bind(http2);
  http2.connect = ((authority: string | URL, options?: http2.ClientSessionOptions, listener?: () => void) => {
    const url = new URL(typeof authority === "string" ? authority : authority.toString());
    const host = url.hostname;
    const port = Number(url.port || 443);
    const session = origHttp2(authority, {
      ...options,
      createConnection: () => {
        const socket = net.connect(Number(proxy.port || 80), proxy.hostname);
        socket.once("connect", () => {
          socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
        });
        return socket;
      },
    }, listener);
    return session;
  }) as typeof http2.connect;
}
