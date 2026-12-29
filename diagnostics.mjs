// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createReleaseArtifact",
    from: "@absolutejs/deploy/release-artifact",
    fields: {
      compressionLevel: "number",
      releaseId: "string",
      sourceRoot: "string",
      temporaryRoot: "string",
    },
  },
  {
    name: "createVerifiedDeployer",
    from: "@absolutejs/deploy/verified",
    fields: {
      appName: "string",
      rootPath: "string",
      organization: "string",
      repository: "string",
      environment: "string",
      targetId: "string",
      resolve: "function",
      healthyRelease: "function",
    },
  },
  {
    name: "createDeployer",
    from: "@absolutejs/deploy",
    fields: { appName: "string", rootPath: "string", clock: "function" },
  },
  {
    name: "createReleaseArtifact",
    from: "@absolutejs/deploy",
    fields: {
      compressionLevel: "number",
      releaseId: "string",
      sourceRoot: "string",
      temporaryRoot: "string",
    },
  },
];
function inspectDeploy(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (
      ["releaseId", "sourceRoot", "rootPath", "appName"].includes(key) &&
      !(value.trim().length > 0)
    )
      errors.add("Use nonblank text for " + key);
  }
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
