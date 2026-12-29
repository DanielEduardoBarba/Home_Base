import { describe, expect, test } from "bun:test";
import { redactSecrets } from "../../src/redact";

describe("deploy log redaction", () => {
  test("strips JSON passwords, github tokens, and sudo password lines", () => {
    const raw = `{"password":"hunter2"} github_pat_abcdefghijklmnopqrstuvwxyz ghp_abcdefghijklmnopqrstuvwxyz\nsudo password for daniel:`;
    const out = redactSecrets(raw);
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("github_pat_abcdefghijklmnopqrstuvwxyz");
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz");
    expect(out).not.toContain("daniel");
  });
});
