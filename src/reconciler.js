// Core reconciliation logic. Pure functions: no I/O, no network.
// All inputs are offline manifests already parsed from JSON.

const SEVERITY_ORDER = { P0: 0, P1: 1, P2: 2, P3: 3, P4: 4 };

function indexBy(items, key) {
  const map = new Map();
  for (const item of items ?? []) map.set(item[key], item);
  return map;
}

function teamStatus(teams, name) {
  const team = (teams ?? []).find((t) => t.name === name);
  if (!team) return "unknown";
  return team.status ?? "active";
}

// Follow team-migration / ownership-transfer events to find where a team
// (or a service's ownership) ended up. Returns the final team plus a trail
// of hops used as drift evidence. Cycle-safe.
export function resolveTeamLineage(teamName, changes, { service } = {}) {
  const trail = [];
  let current = teamName;
  const seen = new Set([current]);
  const sorted = [...(changes ?? [])].sort((a, b) =>
    String(a.at ?? "").localeCompare(String(b.at ?? "")),
  );
  let moved = true;
  while (moved) {
    moved = false;
    for (const change of sorted) {
      const appliesToService =
        change.type === "ownership-transfer" &&
        (!change.service || change.service === service) &&
        change.fromTeam === current;
      const appliesToTeam =
        change.type === "team-migration" && change.fromTeam === current;
      if ((appliesToService || appliesToTeam) && !seen.has(change.toTeam)) {
        trail.push({
          type: change.type,
          fromTeam: change.fromTeam,
          toTeam: change.toTeam,
          at: change.at ?? null,
          service: change.service ?? null,
        });
        current = change.toTeam;
        seen.add(current);
        moved = true;
      }
    }
  }
  return { team: current, trail };
}

function isDeprecated(serviceName, changes) {
  return (changes ?? []).some(
    (c) => c.type === "service-deprecation" && c.service === serviceName,
  );
}

// Authoritative owner of one catalog service: repo ownership (ground truth
// of who commits) resolved through the change log. The catalog owner field
// is only a claim, never the source of truth.
function authoritativeOwner(service, repoByService, changes, teams) {
  const repo = repoByService.get(service.name);
  const evidence = [];
  if (!repo) {
    return { owner: null, evidence, reason: "no-repo-asset" };
  }
  const { team, trail } = resolveTeamLineage(repo.team, changes, {
    service: service.name,
  });
  evidence.push(...trail);
  if (teamStatus(teams, team) === "departed") {
    return {
      owner: null,
      evidence,
      reason: "owner-team-departed",
      departedTeam: team,
    };
  }
  return { owner: team, evidence, reason: "repo-ownership" };
}

// Run the full reconciliation and return the drift report.
export function reconcile(manifests) {
  const {
    catalog = [],
    repoOwnership = [],
    slos = [],
    alertRouting = [],
    changes = [],
    teams = [],
  } = manifests;

  const repoByService = new Map();
  for (const repo of repoOwnership) {
    if (repo.service) repoByService.set(repo.service, repo);
  }
  const catalogByName = indexBy(catalog, "name");
  const sloByService = indexBy(slos, "service");
  const routesByService = new Map();
  for (const route of alertRouting) {
    if (!routesByService.has(route.service)) {
      routesByService.set(route.service, []);
    }
    routesByService.get(route.service).push(route);
  }

  const authoritativeOwnership = {};
  const unownedServices = [];
  const misroutedNotifications = [];
  const drift = [];
  const missingAssets = [];
  const ghostServices = [];
  const remediation = [];

  for (const service of catalog) {
    const name = service.name;
    const deprecated = isDeprecated(name, changes);
    const declaredOwners = Array.isArray(service.owners)
      ? service.owners
      : service.owner
        ? [service.owner]
        : [];

    const auth = authoritativeOwner(service, repoByService, changes, teams);
    authoritativeOwnership[name] = {
      owner: auth.owner,
      declaredOwners,
      deprecated,
      evidence: auth.evidence,
    };

    // Unowned services
    if (!auth.owner && !deprecated) {
      unownedServices.push({
        service: name,
        reason: auth.reason,
        departedTeam: auth.departedTeam ?? null,
        declaredOwners,
      });
      remediation.push({
        severity: "P1",
        service: name,
        action: "assign-owner",
        detail: auth.departedTeam
          ? `Owning team '${auth.departedTeam}' departed; reassign the service.`
          : "No repo asset found; register a repo or retire the catalog entry.",
      });
    }

    // Ownership drift, including multi-owner conflicts
    if (auth.owner) {
      const wrongOwners = declaredOwners.filter((o) => o !== auth.owner);
      const departedDeclared = wrongOwners.filter(
        (o) => teamStatus(teams, o) === "departed",
      );
      if (declaredOwners.length === 0) {
        drift.push({
          type: "ownership-missing-in-catalog",
          service: name,
          authoritative: auth.owner,
          declared: [],
        });
        remediation.push({
          severity: "P2",
          service: name,
          action: "set-catalog-owner",
          detail: `Catalog lists no owner; set to '${auth.owner}'.`,
        });
      } else if (wrongOwners.length > 0) {
        drift.push({
          type: declaredOwners.length > 1
            ? "ownership-conflict"
            : "ownership-mismatch",
          service: name,
          authoritative: auth.owner,
          declared: declaredOwners,
          staleOwners: wrongOwners,
          departedOwners: departedDeclared,
          evidence: auth.evidence,
        });
        remediation.push({
          severity: "P2",
          service: name,
          action: "resolve-ownership-conflict",
          detail: `Catalog declares [${declaredOwners.join(", ")}] but authoritative owner is '${auth.owner}'. Remove stale owners${departedDeclared.length ? ` (departed: ${departedDeclared.join(", ")})` : ""}.`,
        });
      }
    }

    // Missing assets
    if (!repoByService.get(name) && !deprecated) {
      missingAssets.push({ service: name, asset: "repo" });
    }
    if (!sloByService.get(name) && !deprecated) {
      missingAssets.push({ service: name, asset: "slo" });
      remediation.push({
        severity: "P3",
        service: name,
        action: "define-slo",
        detail: "Service has no SLO definition.",
      });
    }
    if (!routesByService.has(name) && !deprecated) {
      missingAssets.push({ service: name, asset: "alert-route" });
      remediation.push({
        severity: "P0",
        service: name,
        action: "add-alert-route",
        detail: "No alert route exists; incidents for this service page nobody.",
      });
    }

    // SLO drift
    const slo = sloByService.get(name);
    if (slo && auth.owner && slo.owner && slo.owner !== auth.owner) {
      drift.push({
        type: "slo-owner-mismatch",
        service: name,
        authoritative: auth.owner,
        declared: [slo.owner],
      });
      remediation.push({
        severity: "P3",
        service: name,
        action: "fix-slo-owner",
        detail: `SLO owned by '${slo.owner}', should be '${auth.owner}'.`,
      });
    }

    // Stale dependencies
    for (const dep of service.dependencies ?? []) {
      const target = catalogByName.get(dep);
      if (!target) {
        drift.push({ type: "dependency-unknown", service: name, dependency: dep });
        remediation.push({
          severity: "P3",
          service: name,
          action: "prune-dependency",
          detail: `Dependency '${dep}' is not in the catalog; remove or register it.`,
        });
      } else if (isDeprecated(dep, changes)) {
        drift.push({
          type: "dependency-deprecated",
          service: name,
          dependency: dep,
        });
        remediation.push({
          severity: "P3",
          service: name,
          action: "migrate-dependency",
          detail: `Dependency '${dep}' is deprecated; migrate to its replacement.`,
        });
      }
    }

    // Stale docs referencing departed teams
    for (const doc of service.docs ?? []) {
      const mentionsDeparted = (teams ?? [])
        .filter((t) => t.status === "departed")
        .filter(
          (t) => doc.owner === t.name || (doc.text ?? "").includes(t.name),
        );
      if (mentionsDeparted.length > 0) {
        drift.push({
          type: "doc-references-departed-team",
          service: name,
          doc: doc.path ?? doc.name ?? "unknown-doc",
          departedTeams: mentionsDeparted.map((t) => t.name),
        });
        remediation.push({
          severity: "P4",
          service: name,
          action: "refresh-doc",
          detail: `Doc references departed team(s): ${mentionsDeparted.map((t) => t.name).join(", ")}.`,
        });
      }
    }
  }

  // Alert routing vs authoritative ownership
  for (const route of alertRouting) {
    const targetTeam = route.team;
    const status = teamStatus(teams, targetTeam);
    const auth = authoritativeOwnership[route.service];
    if (status === "departed") {
      const { team: migratedTo } = resolveTeamLineage(targetTeam, changes, {
        service: route.service,
      });
      const stillDeparted = teamStatus(teams, migratedTo) === "departed";
      misroutedNotifications.push({
        service: route.service,
        route: route.channel ?? route.name ?? null,
        sentTo: targetTeam,
        problem: "team-departed",
        shouldRouteTo: stillDeparted ? (auth?.owner ?? null) : migratedTo,
      });
      remediation.push({
        severity: "P0",
        service: route.service,
        action: "reroute-alerts",
        detail: `Alerts go to departed team '${targetTeam}'; reroute to '${stillDeparted ? (auth?.owner ?? "UNOWNED") : migratedTo}'.`,
      });
    } else if (auth?.owner && targetTeam !== auth.owner) {
      misroutedNotifications.push({
        service: route.service,
        route: route.channel ?? route.name ?? null,
        sentTo: targetTeam,
        problem: "wrong-team",
        shouldRouteTo: auth.owner,
      });
      remediation.push({
        severity: "P0",
        service: route.service,
        action: "reroute-alerts",
        detail: `Alerts go to '${targetTeam}' but authoritative owner is '${auth.owner}'.`,
      });
    }
  }

  // Repos/routes for services that vanished from the catalog entirely
  for (const repo of repoOwnership) {
    if (repo.service && !catalogByName.has(repo.service)) {
      ghostServices.push({
        service: repo.service,
        asset: "repo",
        team: repo.team,
      });
      remediation.push({
        severity: "P1",
        service: repo.service,
        action: "register-service",
        detail: `Repo '${repo.repo ?? repo.service}' owned by '${repo.team}' has no catalog entry.`,
      });
    }
  }

  const remediationOrder = remediation.sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.service.localeCompare(b.service),
  );

  return {
    authoritativeOwnership,
    unownedServices,
    misroutedNotifications,
    drift,
    missingAssets,
    ghostServices,
    remediationOrder,
  };
}
