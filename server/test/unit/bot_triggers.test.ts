import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createServer, type Server } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "../../src/config";
import { _resetBotsStoreForTests, createBot } from "../../src/bots";
import { _resetBotSecretsForTests, setBotSecret } from "../../src/bot_secrets";
import {
  _resetBotTriggersForTests,
  _setGitLsRemoteForTests,
  _setImapForTests,
  _setTriggerWakeForTests,
  createBotTrigger,
  getBotTrigger,
  handleBotWebhook,
  listBotTriggers,
  pollEmailTrigger,
  pollGitTrigger,
  rotateBotTriggerSecret,
  signWebhookBody,
  tickBotTriggers,
  updateBotTrigger,
} from "../../src/bot_triggers";
import { imapNewMail, parseFetchHeaders } from "../../src/imap_poll";
import { buildHomebaseTools } from "../../src/homebase_tools";

type Wake = { botId: string; prompt: string; sourceLabel: string };
let wakes: Wake[] = [];

describe("bot event triggers (1.26)", () => {
  beforeEach(() => {
    _resetBotsStoreForTests();
    _resetBotTriggersForTests();
    _resetBotSecretsForTests();
    wakes = [];
    _setTriggerWakeForTests(async (w) => {
      wakes.push(w);
      return { ok: true };
    });
  });
  afterEach(() => {
    _setTriggerWakeForTests(null);
    _setImapForTests(null);
    _setGitLsRemoteForTests(null);
  });

  test("webhook: signed request wakes; bad/missing signature and unknown id refused", async () => {
    const bot = await createBot({ name: "HookBot" });
    const { trigger, signingSecret } = createBotTrigger(bot.id, {
      kind: "webhook",
      name: "deploy",
      wakePrompt: "Check the deploy.",
    });
    expect(signingSecret).toMatch(/^[0-9a-f]{48}$/);
    expect(trigger.hookPath).toBe(`/hooks/bots/${trigger.id}`);
    expect(JSON.stringify(trigger)).not.toContain(signingSecret!);
    expect(readFileSync(join(RUNTIME_DIR, "bot_triggers.json"), "utf8")).not.toContain(signingSecret!);

    const body = JSON.stringify({ hello: "world" });
    const ok = await handleBotWebhook(trigger.id, { "X-HomeBase-Signature": signWebhookBody(signingSecret!, body) }, body);
    expect(ok.status).toBe(202);
    expect(ok.body.woke).toBe(true);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.botId).toBe(bot.id);
    expect(wakes[0]!.prompt).toContain("Check the deploy.");
    expect(wakes[0]!.prompt).toContain("untrusted outside data");

    expect((await handleBotWebhook(trigger.id, {}, body)).status).toBe(401);
    expect(
      (await handleBotWebhook(trigger.id, { "x-homebase-signature": signWebhookBody("wrong", body) }, body)).status,
    ).toBe(401);
    expect((await handleBotWebhook("nope", {}, body)).status).toBe(404);
    expect(wakes).toHaveLength(1);

    // Rotating invalidates the old secret.
    const { signingSecret: next } = rotateBotTriggerSecret(trigger.id);
    expect(
      (await handleBotWebhook(trigger.id, { "x-homebase-signature": signWebhookBody(signingSecret!, body) }, body)).status,
    ).toBe(401);
    updateBotTrigger(trigger.id, { cooldownMs: 10_000 });
    const after = await handleBotWebhook(trigger.id, { "x-homebase-signature": signWebhookBody(next, body) }, body);
    expect(after.status).toBe(202);
  });

  test("webhook cooldown, delivery-id replay, GitHub event + branch filters, ping", async () => {
    const bot = await createBot({ name: "GhBot" });
    const { trigger, signingSecret } = createBotTrigger(bot.id, {
      kind: "webhook",
      wakePrompt: "Review the push.",
      events: ["push"],
      branches: ["main"],
    });
    const send = (event: string, payload: unknown, delivery: string) => {
      const body = JSON.stringify(payload);
      return handleBotWebhook(
        trigger.id,
        {
          "x-hub-signature-256": signWebhookBody(signingSecret!, body),
          "x-github-event": event,
          "x-github-delivery": delivery,
        },
        body,
      );
    };
    expect((await send("ping", {}, "d0")).body.reason).toBe("ping");
    expect((await send("issues", { action: "opened" }, "d1")).body.reason).toBe("event filtered");
    expect((await send("push", { ref: "refs/heads/dev" }, "d2")).body.reason).toBe("branch filtered");
    const woke = await send(
      "push",
      { ref: "refs/heads/main", repository: { full_name: "o/r" }, commits: [{ id: "abcdef123", message: "fix: x\nbody" }] },
      "d3",
    );
    expect(woke.body.woke).toBe(true);
    expect(wakes[0]!.prompt).toContain("repo: o/r");
    expect(wakes[0]!.prompt).toContain("commit abcdef1: fix: x");
    expect((await send("push", { ref: "refs/heads/main" }, "d3")).body.reason).toBe("duplicate");
    expect((await send("push", { ref: "refs/heads/main" }, "d4")).body.reason).toBe("cooldown");
    expect(wakes).toHaveLength(1);
  });

  test("a delivery rejected for cooldown is not remembered: redelivery after cooldown wakes (QA B3)", async () => {
    const bot = await createBot({ name: "RedeliverBot" });
    const { trigger, signingSecret } = createBotTrigger(bot.id, { kind: "webhook", wakePrompt: "Go." });
    const send = (delivery: string) => {
      const body = JSON.stringify({ n: delivery });
      return handleBotWebhook(
        trigger.id,
        { "x-hub-signature-256": signWebhookBody(signingSecret!, body), "x-github-delivery": delivery },
        body,
      );
    };
    const t0 = Date.now();
    try {
      setSystemTime(new Date(t0));
      expect((await send("r1")).body.woke).toBe(true);
      expect((await send("r2")).body.reason).toBe("cooldown");
      expect(getBotTrigger(trigger.id)!.recentDeliveries).toEqual(["r1"]);
      setSystemTime(new Date(t0 + getBotTrigger(trigger.id)!.cooldownMs + 1000));
      const again = await send("r2");
      expect(again.body.reason).not.toBe("duplicate");
      expect(again.body.woke).toBe(true);
      expect((await send("r2")).body.reason).toBe("duplicate");
      expect(wakes).toHaveLength(2);
    } finally {
      setSystemTime();
    }
  });

  test("git poll: baseline never wakes, new SHA wakes once, unchanged does not", async () => {
    const bot = await createBot({ name: "GitBot" });
    const { trigger } = createBotTrigger(bot.id, {
      kind: "git",
      remote: "https://github.com/o/r.git",
      ref: "refs/heads/main",
      wakePrompt: "New commits landed.",
    });
    let sha = "a".repeat(40);
    const calls: Array<[string, string]> = [];
    _setGitLsRemoteForTests(async (remote, ref) => {
      calls.push([remote, ref]);
      return sha;
    });
    expect((await pollGitTrigger(getBotTrigger(trigger.id)!)).reason).toBe("baseline");
    expect((await pollGitTrigger(getBotTrigger(trigger.id)!)).reason).toBe("no change");
    sha = "b".repeat(40);
    expect((await pollGitTrigger(getBotTrigger(trigger.id)!)).woke).toBe(true);
    expect(wakes[0]!.prompt).toContain("aaaaaaa -> bbbbbbb");
    expect(calls[0]).toEqual(["https://github.com/o/r.git", "refs/heads/main"]);
    // Option-looking remotes are refused at create.
    expect(() =>
      createBotTrigger(bot.id, { kind: "git", remote: "--upload-pack=evil", wakePrompt: "x" }),
    ).toThrow();
    // Scheduler respects pollMs.
    expect(await tickBotTriggers(Date.now())).toBe(0);
    expect(await tickBotTriggers(Date.now() + 10 * 60_000)).toBe(1);
  });

  test("email poll: password only via secret NAME; headers only; baseline then wake", async () => {
    const bot = await createBot({ name: "MailBot" });
    expect(() =>
      createBotTrigger(bot.id, {
        kind: "email",
        imapHost: "imap.example.com",
        imapUser: "me@example.com",
        imapPassword: "hunter2",
        wakePrompt: "x",
      }),
    ).toThrow();
    const { trigger } = createBotTrigger(bot.id, {
      kind: "email",
      imapHost: "imap.example.com",
      imapUser: "me@example.com",
      imapPasswordSecret: "MAIL_PASS",
      wakePrompt: "Triage new mail.",
    });
    expect((await pollEmailTrigger(getBotTrigger(trigger.id)!)).reason).toBe("missing password secret");
    setBotSecret(bot.id, "MAIL_PASS", "hunter2");
    let seenPassword = "";
    let msgs = [{ uid: 10, from: "a@x", subject: "old", date: "d" }];
    _setImapForTests(async (o) => {
      seenPassword = o.password;
      return { uidNext: 11, messages: msgs.filter((m) => m.uid > o.sinceUid) };
    });
    expect((await pollEmailTrigger(getBotTrigger(trigger.id)!)).reason).toBe("baseline");
    expect(seenPassword).toBe("hunter2");
    msgs = [...msgs, { uid: 11, from: "boss@x", subject: "Urgent", date: "today" }];
    const r = await pollEmailTrigger(getBotTrigger(trigger.id)!);
    expect(r.woke).toBe(true);
    expect(wakes[0]!.prompt).toContain("Subject: Urgent");
    expect(wakes[0]!.prompt).not.toContain("hunter2");
    expect(getBotTrigger(trigger.id)!.lastSeen).toBe("11");
  });

  test("imapNewMail talks to a real (fake) IMAP server: EXAMINE, UID SEARCH, header PEEK", async () => {
    const seen: string[] = [];
    const server: Server = createServer((sock) => {
      sock.write("* OK fake ready\r\n");
      let buf = "";
      sock.on("data", (d) => {
        buf += String(d);
        let i: number;
        while ((i = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const [tag, ...rest] = line.split(" ");
          const cmd = rest.join(" ");
          seen.push(cmd.replace(/"[^"]*" "[^"]*"/, '"u" "***"'));
          if (cmd.startsWith("LOGIN")) sock.write(`${tag} OK logged in\r\n`);
          else if (cmd.startsWith("EXAMINE")) sock.write(`* OK [UIDNEXT 13] next\r\n${tag} OK [READ-ONLY] done\r\n`);
          else if (cmd.startsWith("UID SEARCH")) sock.write(`* SEARCH 12\r\n${tag} OK search\r\n`);
          else if (cmd.startsWith("UID FETCH")) {
            const hdr = "From: Boss <b@x>\r\nSubject: =?utf-8?B?SGVsbG8=?=\r\nDate: Fri\r\n\r\n";
            sock.write(`* 3 FETCH (UID 12 BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {${hdr.length}}\r\n${hdr})\r\n${tag} OK fetch\r\n`);
          } else if (cmd.startsWith("LOGOUT")) {
            sock.write(`* BYE\r\n${tag} OK bye\r\n`);
            sock.end();
          } else sock.write(`${tag} BAD\r\n`);
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const res = await imapNewMail({
        host: "127.0.0.1",
        port,
        tls: false,
        user: "u",
        password: "p",
        mailbox: "INBOX",
        sinceUid: 11,
      });
      expect(res.uidNext).toBe(13);
      expect(res.messages).toEqual([{ uid: 12, from: "Boss <b@x>", subject: "Hello", date: "Fri" }]);
      expect(seen.some((s) => s.startsWith("EXAMINE"))).toBe(true);
      expect(seen.some((s) => s.includes("BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)]"))).toBe(true);
      expect(seen.some((s) => /STORE|EXPUNGE|BODY\[\]/.test(s))).toBe(false);
    } finally {
      server.close();
    }
    expect(parseFetchHeaders("nothing")).toEqual([]);
  });

  test("seatmates cannot manage triggers; operator MCP can; triggers are per-bot", async () => {
    const a = await createBot({ name: "TrigA" });
    const b = await createBot({ name: "TrigB" });
    const seat = buildHomebaseTools(a.projectId, false, {}, "cursor");
    for (const n of ["list", "create", "update", "delete"]) {
      expect(seat[`homebase_bot_trigger_${n}`]).toBeUndefined();
    }
    const mcp = buildHomebaseTools("", false, {}, "mcp");
    const made = JSON.parse(
      await mcp.homebase_bot_trigger_create!.execute({ botId: a.id, kind: "webhook", wakePrompt: "go" }),
    );
    expect(made.signingSecret).toBeTruthy();
    expect(listBotTriggers(a.id)).toHaveLength(1);
    expect(listBotTriggers(b.id)).toHaveLength(0);
    expect(() => updateBotTrigger(made.trigger.id, { name: "x" }, b.id)).toThrow();
    const listed = await mcp.homebase_bot_trigger_list!.execute({ botId: a.id });
    expect(listed).not.toContain(made.signingSecret);
  });
});
