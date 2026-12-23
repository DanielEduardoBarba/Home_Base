import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEYRING_LOOKUP_SCRIPT } from "../../src/cursor_ide_session";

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

class _Item:
    def get_secret(self):
        return _Value()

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

function lookup(application: string): string {
  return spawnSync(python!, ["-c", KEYRING_LOOKUP_SCRIPT], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, PYTHONPATH: dir, HB_CURSOR_APP: application },
    timeout: 8_000,
  }).stdout;
}

describe.skipIf(!python)("Cursor keyring lookup", () => {
  test("finds the password when the keyring lists an item that no longer exists", () => {
    expect(lookup("Cursor")).toBe("fake-master-password");
  });

  test("prints nothing when there is no matching entry", () => {
    expect(lookup("cursor")).toBe("");
  });
});
