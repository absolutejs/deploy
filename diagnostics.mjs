// Read literal deployment settings only. Never open an archive or call a target.
const root = "@absolutejs/deploy";
const targets = [root, root + "/release-artifact"].flatMap((from) =>
  [
    "createReleaseArtifact",
    "receiveReleaseArtifact",
    "extractReleaseArtifact",
  ].map((name) => ({ from, name })),
);
targets.push(
  {
    from: root,
    name: "createDeployer",
    methods: ["deploy", "prune", "readReleaseMeta", "rollback"],
  },
  {
    from: root + "/verified",
    name: "createVerifiedDeployer",
    methods: ["deploy", "migrateCurrent", "retryRecovery", "rollback"],
  },
);
function inspectDeploy(r, { absent, unknown }) {
  const { get, call, errors, warnings, pending, prod } = r;
  const verified = call.name === "createVerifiedDeployer";
  function pattern(key, re) {
    r.text(key);
    if (typeof get(key) === "string" && !re.test(get(key)))
      errors.add("Check " + key);
  }
  function release(key) {
    pattern(key, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
  }
  function excludes(key) {
    if (get(key) === absent) return;
    const rows = call.members(key, "list");
    if (!rows) {
      if (get(key) === unknown && !call.objectLiteral(key)) pending.add(key);
      else errors.add("Supply a list for " + key);
      return;
    }
    for (const row of rows) {
      const v = row.literal("$self");
      if (v === unknown) pending.add(key);
      else if (
        typeof v !== "string" ||
        !v ||
        /^[-/]|[\0\r\n]/.test(v) ||
        (key === "excludeNames" ? v.includes("/") : v.split("/").includes(".."))
      )
        errors.add(
          key === "excludeNames"
            ? "Use bare file names in excludeNames"
            : "Use relative paths within the source in exclude",
        );
    }
  }
  if (call.method) {
    if (call.method === "prune") {
      r.required("keep");
      r.limit("keep", 0);
      return;
    }
    if (!verified && call.method === "deploy") {
      if (get("$self") === absent || !r.object("$self")) return;
      if (get("resumeReleaseId") !== absent) release("resumeReleaseId");
      if (get("dryRun") === unknown) pending.add("dryRun");
      else if (get("dryRun") !== absent && typeof get("dryRun") !== "boolean")
        errors.add("Use a boolean for dryRun");
      return;
    }
    release("$self");
    if (verified && call.method !== "rollback") {
      const first = call.method === "deploy";
      if (first && call.argumentLiteral(1, "firstDeployment") === absent)
        return;
      for (const [key, max] of [
        ["operator", 120],
        ["reason", 500],
      ]) {
        const value = call.argumentLiteral(
          1,
          (first ? "firstDeployment." : "") + key,
        );
        if (value === unknown) pending.add(key);
        else if (
          typeof value !== "string" ||
          !value.trim() ||
          value.length > max
        )
          errors.add(
            "Provide approval " + key + " within " + max + " characters",
          );
      }
    }
    return;
  }
  if (get("$self") === unknown && !r.structured("$self")) {
    pending.add("options");
    return;
  }
  if (call.name === "createReleaseArtifact") {
    r.text("sourceRoot");
    r.optionalText("temporaryRoot");
    if (get("releaseId") !== absent) release("releaseId");
    r.limit("compressionLevel");
    r.range("compressionLevel", 9);
    excludes("exclude");
    excludes("excludeNames");
    if (prod && get("excludeNames") === absent)
      warnings.add("Stage a clean source or exclude nested environment files");
    return;
  }
  if (call.name === "receiveReleaseArtifact") {
    r.text("destination");
    pattern("expectedSha256", /^[a-f0-9]{64}$/);
    r.required("expectedBytes");
    r.limit("expectedBytes");
    r.limit("maxBytes");
    const max = get("maxBytes") === absent ? 2147483648 : get("maxBytes");
    if (
      typeof max === "number" &&
      typeof get("expectedBytes") === "number" &&
      get("expectedBytes") > max
    )
      errors.add("expectedBytes exceeds maxBytes");
    r.methods("stream", "getReader");
    return;
  }
  if (call.name === "extractReleaseArtifact") {
    r.text("archivePath");
    r.text("destination");
    excludes("excludeNames");
    if (
      typeof get("destination") === "string" &&
      /^[./]+$/.test(get("destination"))
    )
      errors.add("Choose a dedicated extraction destination");
    return;
  }
  r.text("appName");
  const target = call.factory("target");
  if (
    !(
      target?.from === root &&
      ["localTarget", "sshTarget"].includes(target.name)
    )
  )
    r.methods("target", "exec", "upload");
  if (verified) {
    pattern("rootPath", /^(\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*)+$/);
    for (const key of ["environment", "targetId", "repository", "organization"])
      r.text(key);
    r.callback("resolve");
    r.callback("healthyRelease");
    r.methods("processManager", "reload", "stop");
    if (get("migrationAuthority") !== absent)
      r.methods(
        "migrationAuthority",
        "current",
        "verify",
        "holdAndVerifyRecovery",
      );
    if (get("recoveryAuthority") !== absent && r.object("recoveryAuthority")) {
      r.text("recoveryAuthority.scope");
      r.callback("recoveryAuthority.inspect");
    }
    return;
  }
  r.optionalText("rootPath");
  r.callback("clock", true);
  const path = get("rootPath");
  if (
    typeof path === "string" &&
    (!/^[a-zA-Z0-9_./-]+$/.test(path) ||
      path.startsWith("-") ||
      path.split("/").includes("..") ||
      !path.replace(/[./]/g, ""))
  )
    errors.add("Choose a dedicated rootPath");
  if (r.object("source")) {
    pattern("source.kind", /^directory$/);
    r.text("source.root");
  }
  if (get("processManager") !== absent) r.methods("processManager", "reload");
  if (get("verify") !== absent && get("verify") !== null) {
    if (!r.object("verify")) return;
    pattern("verify.kind", /^(custom|tcp|http)$/);
    const kind = get("verify.kind");
    if (kind === "custom") r.callback("verify.check");
    if (kind === "tcp") {
      r.text("verify.host");
      r.required("verify.port");
      r.limit("verify.port");
      r.range("verify.port", 65535);
    }
    if (kind === "http") {
      r.required("verify.url");
      r.endpoint("verify.url");
      r.limit("verify.expectStatus", 100);
      r.range("verify.expectStatus", 599, 100);
    }
    r.limit("verify.retries", 0);
    r.limit("verify.intervalMs", 0);
  } else if (prod && get("steps") === absent)
    errors.add("Configure production readiness verification");
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "deploy diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectDeploy);
  },
};
