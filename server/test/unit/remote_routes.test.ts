import { describe, expect, test } from "bun:test";
import {
  CONNECT_TAILSCALE,
  LAN_NET,
  TS_NET,
  WG_NET,
  cidrOverlaps,
  coexistenceProblems,
  routeConflicts,
  selectRoute,
  tailscaleUpArgs,
  type RouteId,
  type RouteStatus,
} from "../../src/remote_routes";
import { PUBLIC_CLIENT_DNS } from "../../src/wireguard";

function route(
  id: RouteId,
  up: boolean,
  error: string | null = null,
): RouteStatus {
  const urls: Record<RouteId, string> = {
    tailscale: "http://host.example.ts.net:8080",
    wireguard: "http://10.6.0.1:8080",
    cloudflare: "https://home.example.com",
  };
  return {
    id,
    installed: up || Boolean(error),
    up,
    url: up ? urls[id] : null,
    error,
  };
}

const table: { name: string; on: RouteId[]; selected: RouteId | null }[] = [
  { name: "tailscale alone", on: ["tailscale"], selected: "tailscale" },
  { name: "wireguard alone", on: ["wireguard"], selected: null },
  { name: "cloudflare alone", on: ["cloudflare"], selected: null },
  { name: "tailscale and wireguard", on: ["tailscale", "wireguard"], selected: "tailscale" },
  { name: "tailscale and cloudflare", on: ["tailscale", "cloudflare"], selected: "tailscale" },
  { name: "wireguard and cloudflare", on: ["wireguard", "cloudflare"], selected: null },
  {
    name: "all three",
    on: ["tailscale", "wireguard", "cloudflare"],
    selected: "tailscale",
  },
];

describe("selectRoute", () => {
  for (const row of table) {
    test(row.name, () => {
      const on = new Set(row.on);
      const choice = selectRoute({
        tailscale: route("tailscale", on.has("tailscale")),
        wireguard: route("wireguard", on.has("wireguard")),
        cloudflare: route("cloudflare", on.has("cloudflare")),
      });
      expect(choice.selected).toBe(row.selected);
      if (row.selected) {
        expect(choice.errors).toEqual([]);
        expect(choice.url).toBeTruthy();
      } else {
        expect(choice.url).toBeNull();
        expect(choice.errors.some((item) => item.error === CONNECT_TAILSCALE)).toBe(true);
      }
    });
  }

  test("Tailscale down off-LAN asks to connect Tailscale and does not fall back", () => {
    const choice = selectRoute({
      tailscale: route("tailscale", false),
      wireguard: route("wireguard", true),
      cloudflare: route("cloudflare", true),
    });
    expect(choice.selected).toBeNull();
    expect(choice.url).toBeNull();
    expect(choice.errors).toEqual([{ id: "tailscale", error: CONNECT_TAILSCALE }]);
  });

  test("a Tailscale failure stays visible and is not replaced by WireGuard", () => {
    const choice = selectRoute({
      tailscale: route("tailscale", false, "tailscale up failed"),
      wireguard: route("wireguard", true),
      cloudflare: route("cloudflare", false, "cloudflared did not start"),
    });
    expect(choice.selected).toBeNull();
    expect(choice.url).toBeNull();
    expect(choice.errors).toEqual([
      { id: "tailscale", error: "tailscale up failed" },
      { id: "cloudflare", error: "cloudflared did not start" },
    ]);
  });
});

describe("coexistence", () => {
  test("WireGuard and Tailscale prefixes do not overlap", () => {
    expect(cidrOverlaps(WG_NET, TS_NET)).toBe(false);
    expect(cidrOverlaps(LAN_NET, WG_NET)).toBe(false);
    expect(cidrOverlaps(LAN_NET, TS_NET)).toBe(false);
  });

  test("tailscale up refuses routes that collide and does not take DNS or the exit node", () => {
    const home = tailscaleUpArgs({ advertiseLan: true, lanCidr: LAN_NET });
    expect(home.error).toBeNull();
    const text = home.args.join(" ");
    expect(text).toContain("--accept-dns=false");
    expect(text).toContain("--accept-routes=false");
    expect(text).toContain("--netfilter-mode=off");
    expect(text).toContain("--advertise-exit-node=false");
    expect(text).toContain(`--advertise-routes=${LAN_NET}`);
    expect(text).not.toContain("--advertise-exit-node=true");
    expect(tailscaleUpArgs({ advertiseLan: true, lanCidr: WG_NET }).error).toMatch(/overlaps/);
    expect(tailscaleUpArgs({ advertiseLan: true, lanCidr: TS_NET }).error).toMatch(/overlaps/);
  });

  test("MagicDNS does not override the WireGuard client DNS", () => {
    const problems = coexistenceProblems({ wgClientDns: PUBLIC_CLIENT_DNS });
    expect(problems).toEqual([]);
    expect(PUBLIC_CLIENT_DNS).toBe("1.1.1.1, 8.8.8.8");
    const overridden = coexistenceProblems({
      wgClientDns: "100.100.100.100",
    });
    expect(overridden.some((line) => line.includes("MagicDNS"))).toBe(true);
  });

  test("live routes may use wg0 and tailscale0 without stealing each other", () => {
    const ok = [
      "default via 192.168.1.1 dev wlp1s0",
      "10.6.0.0/24 dev wg0 proto kernel scope link",
      "100.64.0.0/10 dev tailscale0",
      "192.168.1.0/24 dev wlp1s0 proto kernel scope link",
    ].join("\n");
    expect(routeConflicts(ok)).toEqual([]);
    expect(routeConflicts("10.6.0.0/24 dev tailscale0")).toHaveLength(1);
    expect(routeConflicts("192.168.1.0/24 dev tailscale0")).toHaveLength(1);
    expect(routeConflicts("100.64.0.0/10 dev wg0")).toHaveLength(1);
    expect(routeConflicts("default via 100.64.0.1 dev tailscale0")).toHaveLength(1);
  });
});
