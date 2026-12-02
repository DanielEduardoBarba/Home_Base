// Subprocess probe: starts a recursive job the way production does (NO test role override),
// so the launch-time stub flag is the only thing that can pick stub roles.
import { _resetCursorJobsForTests, _setCursorJobDepsForTests, _setRecursiveReportDirForTests, _setRecursiveSettingsForTests, _setRecursiveWorkRootForTests, _setRecursiveMinBudgetForTests, startCursorJob } from "../../src/cursor_jobs";
import { DEFAULT_SETTINGS } from "../../src/recursive/settings";

const [repo, workRoot, reportDir, extra] = process.argv.slice(2) as [string, string, string, string | undefined];
let n = 0;
_setCursorJobDepsForTests({
  configured: () => true,
  getProject: () => ({ path: repo }),
  createChat: (() => ({ id: `chat-${++n}`, running: false, messages: [] })) as never,
  workspace: (() => ({ tabs: [] })) as never,
  runner: async () => {
    throw new Error("real worker runner must not be used in this probe");
  },
  validateModel: async () => {},
  lastRunError: () => undefined,
  modelIds: async () => ["auto", "composer-2", "other-model"],
});
_setRecursiveWorkRootForTests(workRoot);
_setRecursiveReportDirForTests(reportDir);
_setRecursiveMinBudgetForTests(3_600_000);
_setRecursiveSettingsForTests(() => structuredClone(DEFAULT_SETTINGS));
_resetCursorJobsForTests();
let job;
try {
  job = await startCursorJob({
    projectId: "demo",
    prompt: "probe",
    mode: "recursive",
    // hostile-params case returns immediately (real roles would need a live model)
    waitMs: extra ? 0 : 20_000,
    // A hostile MCP caller trying to flip things on: must be ignored.
    recursive: extra ? (JSON.parse(extra) as never) : undefined,
  });
} catch (e) {
  console.log(JSON.stringify({ threw: String(e instanceof Error ? e.message : e) }));
  process.exit(0);
}
console.log(JSON.stringify({ status: job.status, recursive: job.recursive }));
process.exit(0);
