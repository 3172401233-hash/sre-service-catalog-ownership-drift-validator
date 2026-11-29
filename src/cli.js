#!/usr/bin/env node
// CLI: reads offline JSON manifests and prints the reconciliation report.
// Usage: node src/cli.js --catalog catalog.json --repos repos.json \
//          --slos slos.json --alerts alerts.json --changes changes.json \
//          --teams teams.json [--out report.json]
import { readFile, writeFile } from "node:fs/promises";
import { reconcile } from "./reconciler.js";

const REQUIRED = ["catalog", "repos", "slos", "alerts", "changes", "teams"];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i].replace(/^--/, "");
    args[key] = argv[i + 1];
  }
  return args;
}

async function loadJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const missing = REQUIRED.filter((k) => !args[k]);
  if (missing.length > 0) {
    console.error(
      `Missing required arguments: ${missing.map((m) => `--${m}`).join(", ")}`,
    );
    process.exitCode = 2;
    return;
  }
  const [catalog, repoOwnership, slos, alertRouting, changes, teams] =
    await Promise.all([
      loadJson(args.catalog),
      loadJson(args.repos),
      loadJson(args.slos),
      loadJson(args.alerts),
      loadJson(args.changes),
      loadJson(args.teams),
    ]);

  const report = reconcile({
    catalog,
    repoOwnership,
    slos,
    alertRouting,
    changes,
    teams,
  });

  const output = JSON.stringify(report, null, 2);
  if (args.out) {
    await writeFile(args.out, output + "\n");
    console.log(`Report written to ${args.out}`);
  } else {
    console.log(output);
  }
}

main().catch((err) => {
  console.error(`reconcile failed: ${err.message}`);
  process.exitCode = 1;
});
