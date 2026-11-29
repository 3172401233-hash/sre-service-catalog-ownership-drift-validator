import { test } from "node:test";
import assert from "node:assert/strict";
import { reconcile, resolveTeamLineage } from "../src/reconciler.js";

const baseManifests = () => ({
  catalog: [],
  repoOwnership: [],
  slos: [],
  alertRouting: [],
  changes: [],
  teams: [],
});

test("ownership conflict: multiple declared owners, repo is authoritative", () => {
  const m = baseManifests();
  m.teams = [
    { name: "team-payments", status: "active" },
    { name: "team-legacy", status: "departed" },
  ];
  m.catalog = [
    { name: "billing", owners: ["team-payments", "team-legacy"] },
  ];
  m.repoOwnership = [
    { repo: "git/billing", service: "billing", team: "team-payments" },
  ];
  m.slos = [{ service: "billing", owner: "team-payments" }];
  m.alertRouting = [
    { service: "billing", team: "team-payments", channel: "#pay-alerts" },
  ];

  const report = reconcile(m);
  assert.equal(report.authoritativeOwnership.billing.owner, "team-payments");
  const conflict = report.drift.find((d) => d.type === "ownership-conflict");
  assert.ok(conflict, "expected an ownership-conflict drift entry");
  assert.deepEqual(conflict.staleOwners, ["team-legacy"]);
  assert.deepEqual(conflict.departedOwners, ["team-legacy"]);
  assert.equal(report.unownedServices.length, 0);
  const fix = report.remediationOrder.find(
    (r) => r.action === "resolve-ownership-conflict",
  );
  assert.equal(fix.severity, "P2");
});

test("team migration: catalog owner is stale after team-migration", () => {
  const m = baseManifests();
  m.teams = [
    { name: "team-old-platform", status: "departed" },
    { name: "team-platform", status: "active" },
  ];
  m.catalog = [{ name: "search", owner: "team-old-platform" }];
  m.repoOwnership = [
    { repo: "git/search", service: "search", team: "team-old-platform" },
  ];
  m.changes = [
    {
      type: "team-migration",
      fromTeam: "team-old-platform",
      toTeam: "team-platform",
      at: "2026-09-01",
    },
  ];
  m.slos = [{ service: "search", owner: "team-old-platform" }];
  m.alertRouting = [
    { service: "search", team: "team-old-platform", channel: "#old" },
  ];

  const report = reconcile(m);
  // Ownership follows the migration, so the service is NOT unowned.
  assert.equal(report.authoritativeOwnership.search.owner, "team-platform");
  assert.equal(report.unownedServices.length, 0);
  // Catalog owner drift with migration evidence.
  const mismatch = report.drift.find((d) => d.type === "ownership-mismatch");
  assert.ok(mismatch);
  assert.equal(mismatch.evidence[0].type, "team-migration");
  // SLO still owned by the old team.
  assert.ok(report.drift.some((d) => d.type === "slo-owner-mismatch"));
  // Alerts routed to the departed team must be rerouted to the new team.
  const misroute = report.misroutedNotifications.find(
    (n) => n.service === "search",
  );
  assert.equal(misroute.problem, "team-departed");
  assert.equal(misroute.shouldRouteTo, "team-platform");
  const reroute = report.remediationOrder.find(
    (r) => r.action === "reroute-alerts",
  );
  assert.equal(reroute.severity, "P0");
});

test("partial migration: only transferred services move to the new team", () => {
  const m = baseManifests();
  m.teams = [
    { name: "team-monolith", status: "active" },
    { name: "team-checkout", status: "active" },
  ];
  m.catalog = [
    { name: "cart", owner: "team-monolith" },
    { name: "inventory", owner: "team-monolith" },
  ];
  m.repoOwnership = [
    { repo: "git/cart", service: "cart", team: "team-monolith" },
    { repo: "git/inventory", service: "inventory", team: "team-monolith" },
  ];
  // Only 'cart' was transferred; 'inventory' stays with team-monolith.
  m.changes = [
    {
      type: "ownership-transfer",
      service: "cart",
      fromTeam: "team-monolith",
      toTeam: "team-checkout",
      at: "2026-10-15",
    },
  ];
  m.slos = [
    { service: "cart", owner: "team-checkout" },
    { service: "inventory", owner: "team-monolith" },
  ];
  m.alertRouting = [
    { service: "cart", team: "team-checkout", channel: "#checkout" },
    { service: "inventory", team: "team-monolith", channel: "#mono" },
  ];

  const report = reconcile(m);
  assert.equal(report.authoritativeOwnership.cart.owner, "team-checkout");
  assert.equal(
    report.authoritativeOwnership.inventory.owner,
    "team-monolith",
  );
  // Catalog is stale only for the transferred service.
  const mismatches = report.drift.filter(
    (d) => d.type === "ownership-mismatch",
  );
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].service, "cart");
  // No misrouted notifications: routes already match reality.
  assert.equal(report.misroutedNotifications.length, 0);
});

test("stale dependencies: unknown and deprecated targets are flagged", () => {
  const m = baseManifests();
  m.teams = [{ name: "team-a", status: "active" }];
  m.catalog = [
    { name: "gateway", owner: "team-a", dependencies: ["auth-v1", "ghost-svc"] },
    { name: "auth-v1", owner: "team-a" },
  ];
  m.repoOwnership = [
    { repo: "git/gateway", service: "gateway", team: "team-a" },
    { repo: "git/auth-v1", service: "auth-v1", team: "team-a" },
  ];
  m.changes = [
    { type: "service-deprecation", service: "auth-v1", at: "2026-08-01" },
  ];
  m.slos = [{ service: "gateway", owner: "team-a" }];
  m.alertRouting = [{ service: "gateway", team: "team-a" }];

  const report = reconcile(m);
  const depDrift = report.drift.filter((d) => d.service === "gateway");
  assert.ok(
    depDrift.some(
      (d) => d.type === "dependency-deprecated" && d.dependency === "auth-v1",
    ),
  );
  assert.ok(
    depDrift.some(
      (d) => d.type === "dependency-unknown" && d.dependency === "ghost-svc",
    ),
  );
  // Deprecated service itself is exempt from unowned/missing-asset noise.
  assert.ok(!report.unownedServices.some((u) => u.service === "auth-v1"));
});

test("unowned service: owning team departed with no migration", () => {
  const m = baseManifests();
  m.teams = [{ name: "team-disbanded", status: "departed" }];
  m.catalog = [{ name: "reports", owner: "team-disbanded" }];
  m.repoOwnership = [
    { repo: "git/reports", service: "reports", team: "team-disbanded" },
  ];
  m.alertRouting = [
    { service: "reports", team: "team-disbanded", channel: "#reports" },
  ];

  const report = reconcile(m);
  assert.equal(report.authoritativeOwnership.reports.owner, null);
  const unowned = report.unownedServices.find((u) => u.service === "reports");
  assert.equal(unowned.reason, "owner-team-departed");
  // Incident notifications would go to a departed team: P0 misroute.
  const misroute = report.misroutedNotifications.find(
    (n) => n.service === "reports",
  );
  assert.equal(misroute.problem, "team-departed");
  assert.equal(misroute.shouldRouteTo, null);
  // Missing SLO asset is also reported.
  assert.ok(
    report.missingAssets.some(
      (a) => a.service === "reports" && a.asset === "slo",
    ),
  );
});

test("stale docs referencing departed teams produce P4 remediation", () => {
  const m = baseManifests();
  m.teams = [
    { name: "team-core", status: "active" },
    { name: "team-ops-2019", status: "departed" },
  ];
  m.catalog = [
    {
      name: "api",
      owner: "team-core",
      docs: [
        { path: "docs/runbook.md", text: "Escalate to team-ops-2019 on call" },
      ],
    },
  ];
  m.repoOwnership = [{ repo: "git/api", service: "api", team: "team-core" }];
  m.slos = [{ service: "api", owner: "team-core" }];
  m.alertRouting = [{ service: "api", team: "team-core" }];

  const report = reconcile(m);
  const docDrift = report.drift.find(
    (d) => d.type === "doc-references-departed-team",
  );
  assert.ok(docDrift);
  assert.deepEqual(docDrift.departedTeams, ["team-ops-2019"]);
  const refresh = report.remediationOrder.find(
    (r) => r.action === "refresh-doc",
  );
  assert.equal(refresh.severity, "P4");
});

test("remediation order: P0 alert fixes come before ownership and docs", () => {
  const m = baseManifests();
  m.teams = [
    { name: "team-gone", status: "departed" },
    { name: "team-live", status: "active" },
  ];
  m.catalog = [
    {
      name: "checkout",
      owners: ["team-gone"],
      docs: [{ path: "README.md", text: "owned by team-gone" }],
    },
  ];
  m.repoOwnership = [
    { repo: "git/checkout", service: "checkout", team: "team-live" },
  ];
  m.slos = [{ service: "checkout", owner: "team-live" }];
  m.alertRouting = [{ service: "checkout", team: "team-gone" }];

  const report = reconcile(m);
  const severities = report.remediationOrder.map((r) => r.severity);
  assert.deepEqual(severities, [...severities].sort());
  assert.equal(report.remediationOrder[0].severity, "P0");
  assert.equal(report.remediationOrder[0].action, "reroute-alerts");
});

test("ghost repo: repo exists for a service missing from the catalog", () => {
  const m = baseManifests();
  m.teams = [{ name: "team-live", status: "active" }];
  m.repoOwnership = [
    { repo: "git/scheduler", service: "scheduler", team: "team-live" },
  ];

  const report = reconcile(m);
  assert.deepEqual(report.ghostServices, [
    { service: "scheduler", asset: "repo", team: "team-live" },
  ]);
  assert.ok(
    report.remediationOrder.some((r) => r.action === "register-service"),
  );
});

test("resolveTeamLineage chains multiple migrations and survives cycles", () => {
  const changes = [
    { type: "team-migration", fromTeam: "a", toTeam: "b", at: "2026-01-01" },
    { type: "team-migration", fromTeam: "b", toTeam: "c", at: "2026-02-01" },
    { type: "team-migration", fromTeam: "c", toTeam: "a", at: "2026-03-01" },
  ];
  const { team, trail } = resolveTeamLineage("a", changes);
  assert.equal(team, "c");
  assert.equal(trail.length, 2);
});
