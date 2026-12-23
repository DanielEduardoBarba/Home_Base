import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KEYRING_LOOKUP_SCRIPT,
  classifyKeyringLookup,
  keyringProblemMessage,
} from "../../src/cursor_ide_session";

/**
 * Stand-in for PyGObject, so the real keyring is never touched. Like libsecret
 * with a ghost entry, asking it to load every collection fails.
 */
const FAKE_GI = `
class _Flags:
    OPEN_SESSION = 2
    LOAD_COLLECTIONS = 4
    UNLOCK = 4
    LOAD_SECRETS = 8
    NONE = 0

class _Value:
    def get_text(self):
        return "fake-master-password"

import os
MODE = os.environ.get("FAKE_KEYRING", "")

class _Item:
    def get_secret(self):
        return None if MODE == "locked" else _Value()

class Secret:
    ServiceFlags = SearchFlags = SchemaFlags = _Flags

    class SchemaAttributeType:
        STRING = 0

    class Schema:
        @staticmethod
        def new(*args):
            return None

    class Service:
        @staticmethod
        def get_sync(flags, *args):
            if flags & _Flags.LOAD_COLLECTIONS:
                raise Exception("No such secret item at path: .../collection/login/32")
            if MODE == "down":
                raise Exception("Cannot autolaunch D-Bus without X11")
            return object()

        @staticmethod
        def search_sync(service, schema, attributes, flags, *args):
            return [_Item()] if attributes["application"] == "Cursor" else []
`;

const python = Bun.which("python3");
const dir = mkdtempSync(join(tmpdir(), "hb-keyring-"));
mkdirSync(join(dir, "gi"));
writeFileSync(join(dir, "gi", "__init__.py"), "def require_version(*args):\n    pass\n");
writeFileSync(join(dir, "gi", "repository.py"), FAKE_GI);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function lookup(application: string, mode = "") {
  return spawnSync(python!, ["-c", KEYRING_LOOKUP_SCRIPT], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, PYTHONPATH: dir, HB_CURSOR_APP: application, FAKE_KEYRING: mode },
    timeout: 8_000,
  });
}

describe.skipIf(!python)("Cursor keyring lookup", () => {
  test("finds the password when the keyring lists an item that no longer exists", () => {
    expect(classifyKeyringLookup(lookup("Cursor"))).toEqual({ password: "fake-master-password" });
  });

  test("says there is no Cursor entry", () => {
    expect(classifyKeyringLookup(lookup("cursor"))).toEqual({ problem: "no_entry" });
  });

  test("says the entry is locked", () => {
    expect(classifyKeyringLookup(lookup("Cursor", "locked"))).toEqual({ problem: "locked" });
  });

  test("keeps the error text when the keyring service fails", () => {
    expect(classifyKeyringLookup(lookup("Cursor", "down"))).toEqual({
      problem: "failed",
      detail: "Exception: Cannot autolaunch D-Bus without X11",
    });
  });
});

describe("keyring problems", () => {
  test("a lookup that timed out is not reported as a failure of the entry", () => {
    const error = Object.assign(new Error("spawnSync ETIMEDOUT"), { code: "ETIMEDOUT" });
    expect(classifyKeyringLookup({ status: null, error })).toEqual({ problem: "no_answer" });
  });

  test("missing PyGObject is reported as a missing package", () => {
    expect(classifyKeyringLookup({ status: 2 })).toEqual({ problem: "no_tool" });
  });

  test("only a locked keyring is called locked", () => {
    expect(keyringProblemMessage("locked")).toContain("keyring is locked");
    for (const problem of ["no_entry", "no_tool", "failed", "wrong_key", "no_answer"] as const) {
      expect(keyringProblemMessage(problem)).not.toContain("is locked");
      expect(keyringProblemMessage(problem)).toContain("refresh Usage.");
    }
  });
});
