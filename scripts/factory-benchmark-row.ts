/**
 * Print one Factory benchmark row from a Home Base job status object.
 * Accepts the job itself or a webhook body `{ job }`. Does not start a job.
 *
 *   bun scripts/factory-benchmark-row.ts --task 1 --job job.json
 */
import { readFileSync } from "node:fs";

type Usage = {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  model?: string | null;
};

type Finding = { id?: string };

type Job = {
  status?: string;
  summary?: string;
  startedAt?: number;
  finishedAt?: number;
  usage?: Usage | null;
  codeQuality?: { secrets?: Finding[]; slop?: Finding[]; reason?: string } | null;
};

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  const value = i >= 0 ? process.argv[i + 1] : "";
  if (!value) {
    console.error(`missing ${name}`);
    process.exit(2);
  }
  return value;
}

function cell(value: number | null | undefined): string {
  return typeof value === "number" ? String(value) : "";
}

const task = arg("--task");
const raw = JSON.parse(readFileSync(arg("--job"), "utf8")) as { job?: Job } & Job;
const job = raw.job && typeof raw.job === "object" ? raw.job : raw;
const summary = String(job.summary || "");
const tests = /fail/i.test(summary) ? "fail" : /pass/i.test(summary) ? "pass" : "";
const findings = (job.codeQuality?.secrets?.length || 0) + (job.codeQuality?.slop?.length || 0);
const wall =
  typeof job.startedAt === "number" && typeof job.finishedAt === "number"
    ? job.finishedAt - job.startedAt
    : null;
const human = job.status === "needs_you" ? 1 : job.status ? 0 : null;
const usage = job.usage || {};
const label = task === "1" ? "1 bug fix" : task === "2" ? "2 feature" : task === "3" ? "3 tests" : task;
process.stdout.write(
  `| ${label} | Factory auto | ${tests} | ${job.codeQuality ? findings : ""} | ${cell(usage.inputTokens)} | ${cell(usage.outputTokens)} | ${cell(usage.totalTokens)} | ${cell(wall)} | ${cell(human)} |\n`,
);
