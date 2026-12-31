# @absolutejs/deploy

Generic Bun-project deploy pipeline. A `Target` is anywhere you can run a
command and copy a file — a DigitalOcean Droplet over SSH, a Linode box,
your own laptop. Two ops, four words: **exec and upload**.

The bundled `defaultBunPipeline()` covers the case that matters most for
Bun apps on Linux: `prepare → upload → install → build → link → restart
→ verify`. Releases live in `releases/<id>/`, a `current` symlink swaps
atomically, `rollback(releaseId)` re-points the symlink and restarts.

Zero `ssh2` / `node-ssh` dependency — `sshTarget` shells out to the system
`ssh` / `rsync` binaries that already ship on Mac, Linux, and WSL.

## Native application releases (0.26.0)

`@absolutejs/deploy/native-release` publishes the immutable release directory
created by `absolute mobile build android` or `absolute mobile build ios` through
any `@absolutejs/blob` adapter. It verifies the local AAB/IPA's declared size and SHA-256 digest again,
requires a signed build by default, and writes the binary only once under its
content-derived release identity.

```ts
import { createNativeReleaseRegistry } from "@absolutejs/deploy/native-release";
import { s3BlobStore } from "@absolutejs/blob/s3";

const store = s3BlobStore({ client, bucket: "absolute-releases" });
const releases = createNativeReleaseRegistry({ store });

const published = await releases.publish({
  releaseRoot: ".absolutejs/mobile/releases/android/amobile_android_<sha256>",
  channel: "internal",
});

await releases.promote({
  appId: published.record.metadata.appId,
  platform: "android",
  releaseId: published.record.metadata.releaseId,
  channel: "production",
});
```

Channels are small mutable pointers; release records and AAB bytes are
immutable. Promoting an older retained release is therefore a rollback without
rebuilding or copying the binary. Passing `allowUnsigned: true` is required on
both publication and promotion for intentionally non-publishable local-testing
artifacts. The registry uses the structural BlobStore shape, so Deploy does not
take a runtime dependency on `@absolutejs/blob` or a cloud SDK.

Capacitor and Expo release metadata use the same registry contract. A caller
may also pass AbsoluteJS's content-addressed `certification` and an explicit
`certificationRequirement`. The registry revalidates its digest, evidence
semantics, and complete release identity, stores it immutably beside the
artifact, and binds a certification receipt into the promoted channel. A
certified channel cannot be downgraded to an uncertified pointer.

Hosted control planes can set `certificationVerifier` and
`requireTrustedCertification: true`. The verifier returns bounded provenance
(`issuer`, release-ID `subject`, `verifiedAt`, `verificationId`, and
optionally the verified `artifactSha256`) after
checking the supplied `certificationVerification` envelope and organizational
policy. Trusted mode now fails closed unless a new certification includes a
bounded portable Sigstore bundle plus issuer, repository, workflow, ref, and
full source SHA. The application verifier must independently allowlist those
claims and cryptographically verify the exact certification bytes; client
claims are never authority. Provenance is retained with the certification and
returned in publication receipts; verifier credentials never enter the release
object.

### Google Play distribution (0.23.0)

`@absolutejs/deploy/google-play` composes the native registry with Google Play.
The same BlobStore persists stage receipts before external effects, allowing a
retry to reuse an unexpired edit or resumable upload and to reconcile a commit
whose successful response was lost.

```ts
import { createGooglePlayReleasePublisher } from "@absolutejs/deploy/google-play";

export default createGooglePlayReleasePublisher({
  receiptStore: store,
  registry: releases,
});
```

AbsoluteJS supplies the requested track and rollout intent when the developer
runs `absolute mobile publish android --play-track internal`. Google
Application Default Credentials must have Android Publisher access to the app.
Before Gradle runs, the publisher inspects Play's existing bundles and returns
the next version code. It persists that allocation by application and complete
build identity, so retries and promotion to another track reuse the same code.
AbsoluteJS injects it into the AAB and the publisher verifies the upload response
returned that exact code. Serialize publication jobs for one application because
Google Play provides monotonic version codes but no reservation operation.
The default commit behavior is `ERROR_IF_IN_REVIEW`; opting into cancellation
of an existing review must therefore be explicit. Production staged rollouts
use `status: 'inProgress'` with `0 < userFraction < 1`; subsequent calls for the
same release can increase the fraction, halt or resume it, or mark it completed
without uploading the AAB again.

### App Store Connect and TestFlight distribution (0.24.0)

`@absolutejs/deploy/app-store-connect` uses Apple's current Build Upload API,
then waits for the processed build and assigns it to named or ID-addressed
TestFlight groups. It stores only durable Apple resource IDs in retry receipts;
time-limited upload URLs and API credentials are never persisted.

```ts
import { createAppStoreConnectReleasePublisher } from "@absolutejs/deploy/app-store-connect";
import { createGooglePlayReleasePublisher } from "@absolutejs/deploy/google-play";

const google = createGooglePlayReleasePublisher({
  receiptStore: store,
  registry: releases,
});

export default createAppStoreConnectReleasePublisher({
  auth: {
    issuerId: process.env.APP_STORE_CONNECT_ISSUER_ID!,
    keyId: process.env.APP_STORE_CONNECT_KEY_ID!,
    privateKey: process.env.APP_STORE_CONNECT_PRIVATE_KEY!,
  },
  receiptStore: store,
  registry: google,
});
```

Provider wrappers compose, so this one module serves Android and iOS. AbsoluteJS
asks the adapter for a stable next integer build number before Xcode archives;
the allocation is tied to the web build, native-source fingerprint, and marketing
version. Serialize release jobs for one Apple app because App Store Connect has
no build-number reservation operation. Internal groups need no review. External
review is submitted only when explicitly requested.

### Signed mobile web-bundle updates (0.25.13)

`@absolutejs/deploy/mobile-update` publishes the signed immutable update
directory created by `absolute mobile update build`. The trusted server verifies
the ECDSA P-256 signature and every file digest before storing anything, then
selects staged-rollout cohorts from an anonymous installation ID. Native runtime
fingerprints prevent a web bundle from crossing a plugin, permission, Auth, or
local-data ABI boundary.

Immutable assets advertise byte-range support with stable digest ETags. A
conditional `Range`/`If-Range` request receives an exact `206 Content-Range`,
an unsatisfiable range receives `416`, and a stale validator receives the full
asset. This lets native clients resume interrupted transfers without weakening
file-level signature and digest verification.

Expo clients can additionally verify the exact manifest or rollback directive
end-to-end with an X.509 certificate embedded in the native binary. Keep every
still-supported rotation key on the trusted server; the installed binary's
requested key ID selects it.

```ts
import {
  createMobileUpdateHandler,
  createMobileUpdateRegistry,
} from "@absolutejs/deploy/mobile-update";

const updates = createMobileUpdateRegistry({
  health: {
    autoPause: { failureRate: 0.2, minimumReports: 20 },
    secret: process.env.ABSOLUTE_MOBILE_UPDATE_HEALTH_SECRET!,
  },
  publicKeys: { "production-2026": process.env.MOBILE_UPDATE_PUBLIC_KEY! },
  rollout: {
    // Manual advancement is the safe default. Set automatic: true only when a
    // trusted scheduler should advance as qualifying reports arrive.
    stages: [
      {
        rollout: 0.05,
        minimumReports: 20,
        observationMs: 3_600_000,
        maximumFailureRate: 0.05,
      },
      {
        rollout: 0.25,
        minimumReports: 100,
        observationMs: 21_600_000,
        maximumFailureRate: 0.05,
      },
      {
        rollout: 1,
        minimumReports: 100,
        observationMs: 0,
        maximumFailureRate: 0.05,
      },
    ],
  },
  store,
});
const handleUpdate = createMobileUpdateHandler({
  appId: "com.example.product",
  channel: "production",
  expoCodeSigning: {
    keys: {
      main: {
        certificate: process.env.EXPO_UPDATE_CERTIFICATE!,
        privateKey: process.env.EXPO_UPDATE_PRIVATE_KEY!,
      },
    },
  },
  registry: updates,
});

export default updates;
```

Mount `handleUpdate` at
`/__absolute/mobile/updates/production/*`. Manifests are served without caching;
release assets are content-verified and immutable. Files are stored once by
their signed SHA-256 digest across releases; legacy release-scoped objects and
URLs remain readable. Publication results report newly stored and reused file
and byte counts. Promotion only changes a
small channel pointer, and rollback can select a prior release or the embedded
store build without copying bundle bytes.

When `rollout` is configured, the initial publication fraction must match one
of its strictly increasing stages. `advanceUpdateRollout()` retains the exact
promotion generation and advances only after the current stage has enough
terminal health reports, remains below its failure ceiling, and completes its
observation window. `reconcileUpdateRollout()` performs the same transition only
for plans with `automatic: true`. Immutable advancement and operator-control
events make repeated or concurrent evaluation safe. A cancelled rollout is
terminal; an operator pause can be resumed, while an automatic fleet-health
pause requires an explicit re-promotion.

The same registry exposes `inspectUpdateStorage()` and `pruneUpdates()` for
per-application accounting and retention. Pruning is a dry run unless
`apply: true` is explicit. Applied collection first marks eligible releases,
waits a seven-day grace period by default, rechecks every active and fallback
channel reference, and only then deletes immutable objects. Five recent
releases per channel and releases younger than 30 days are retained by default.
Changing the policy to protect a marked release automatically restores it.
Shared content is deleted only when no retained manifest references its digest.
Serialize publication and pruning for each app when using a custom scheduler.

When `health` is configured, selected clients receive a promotion-scoped HMAC
capability and may submit only bounded update outcomes. The registry stores an
HMAC pseudonym instead of the installation ID, deduplicates each outcome, and
exposes `inspectUpdateHealth()`. Download failures are diagnostic only. Once the
configured minimum terminal sample and rollback/quarantine rate are reached, an
immutable marker pauses that exact promotion generation and resolution falls
back to the prior release. Re-promoting creates a fresh generation. Keep the
health secret server-only and apply ordinary ingress rate limits: capabilities
prevent forged or cross-installation evidence, but anonymous installations are
not hardware attestation and cannot prevent a Sybil client from requesting many
identities.

## Infrastructure providers (0.14.0)

Control planes use the normalized `InfrastructureProvider` contract from
`@absolutejs/deploy/infrastructure`. Cloud inventory and lifecycle adapters
live in this package beside their deploy targets so providers never become
scattered across host applications.

```ts
import { createDigitalOceanInfrastructureProvider } from "@absolutejs/deploy/digitalocean-infrastructure";

const provider = createDigitalOceanInfrastructureProvider({
  token: process.env.DIGITALOCEAN_TOKEN!,
  tag: "absolutejs-paas-node",
  regions: [
    {
      region: "nyc3",
      size: "s-2vcpu-4gb",
      image: "ubuntu-24-04-x64",
      sshKeys: [process.env.DIGITALOCEAN_SSH_KEY!],
      userData: process.env.ABSOLUTEJS_NODE_CLOUD_INIT,
    },
  ],
  agent: { preferPrivateNetwork: true, port: 8081 },
});

await provider.listNodes();
await provider.provisionNode({
  idempotencyKey: crypto.randomUUID(),
  name: "absolutejs-node-01",
});
```

The same contract is implemented by GCP, Hetzner, Linode, and Vultr adapters:

- `@absolutejs/deploy/gcp`
- `@absolutejs/deploy/hetzner-infrastructure`
- `@absolutejs/deploy/linode-infrastructure`
- `@absolutejs/deploy/vultr-infrastructure`

GCP uses Application Default Credentials and an immutable instance template.
Every adapter exposes declared capabilities, normalized node identity/state/
address data, list/get/provision/terminate, and regional placement. Application
deployment, draining, migration, and edge cutover remain higher-level
orchestration concerns.

## Global edge ingress (0.17.0)

`EdgeIngressProvider` is the shared lifecycle for a public global ingress over
regional edge pools. It normalizes the listener, backend health check, ordered
regional failover priority, provider resource references, addresses, state,
and idempotent removal. Provider resource construction stays here instead of
leaking DigitalOcean or GCP APIs into a control plane.

```ts
import { createDigitalOceanIngressProvider } from "@absolutejs/deploy/digitalocean-ingress";

const ingress = createDigitalOceanIngressProvider({
  token: process.env.DIGITALOCEAN_TOKEN!,
});

await ingress.reconcileIngress({
  name: "absolutejs-edge",
  idempotencyKey: crypto.randomUUID(),
  backends: [
    { region: "nyc3", resourceId: "regional-lb-east", priority: 1 },
    { region: "sfo3", resourceId: "regional-lb-west", priority: 2 },
  ],
  listener: {
    port: 443,
    protocol: "https",
    targetPort: 443,
    tlsPassthrough: true,
  },
  healthCheck: { protocol: "tcp", port: 443 },
});
```

DigitalOcean uses a Global Load Balancer whose backends are regional load
balancer UUIDs. GCP uses a global external TCP proxy whose backends are
provider-native instance-group or NEG self-links; the adapter also owns its
health check, backend service, proxy, Premium address, and forwarding rule.
Both preserve TLS termination at the regional edge and wait for provider
operations before advancing dependent resources. Creating an adapter does not
provision anything; only `reconcileIngress()` mutates provider state.

```ts
import { createDeployer, sshTarget, systemdManager } from "@absolutejs/deploy";

const deployer = createDeployer({
  appName: "my-app",
  target: sshTarget({
    host: "droplet-1.example.com",
    user: "deploy",
    identity: "~/.ssh/id_ed25519",
  }),
  source: { kind: "directory", root: "./" },
  env: { PORT: "3000", DATABASE_URL: process.env.DATABASE_URL! },
  processManager: systemdManager({ user: "deploy" }),
  verify: { kind: "http", url: "http://localhost:3000/health" },
  hooks: {
    onStepStart: ({ name, releaseId }) => console.log(`▸ ${releaseId} ${name}`),
    onLog: (line, stream, step) =>
      process[stream === "stderr" ? "stderr" : "stdout"].write(
        `[${step}] ${line}\n`,
      ),
  },
});

const release = await deployer.deploy();
console.log(`Deployed ${release.releaseId} in ${release.durationMs}ms`);

console.log(await deployer.status());

// later — atomic rollback
const previous = (await deployer.listReleases()).at(-2);
if (previous) await deployer.rollback(previous);

// optional housekeeping
await deployer.prune({ keep: 5 });

// sunset the active process through the same process-manager contract
await deployer.stop();

// control planes can make teardown win a publish/unpublish race
const controller = new AbortController();
const pending = deployer.deploy({ signal: controller.signal });
controller.abort();
await pending.catch(() => undefined);
await deployer.stop();
```

## v0.0.1 surface

### Targets

| Adapter                                                           | Use                                                                                                                         |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `localTarget({ root, env? })`                                     | Tests, local-dev, and "deploy to the same box" workflows.                                                                   |
| `sshTarget({ host, user?, port?, identity?, sshFlags?, rsync? })` | Any VPS — DigitalOcean Droplets, Linode, Hetzner, Vultr, Lightsail, Scaleway. Uses the system `ssh` / `rsync` — no npm dep. |

A `Target` is just:

```ts
type Target = {
  description: string;
  exec(
    cmd: string,
    opts?: { cwd?; env?; timeoutMs?; onLog?; stdin? },
  ): Promise<{ stdout; stderr; exitCode }>;
  upload(
    local: string,
    remote: string,
    opts?: { exclude?; deleteOrphans? },
  ): Promise<void>;
  close?(): Promise<void>;
};
```

If you can implement those two methods, you can deploy through `@absolutejs/deploy`. Provider-specific adapters that don't fit this shape (Cloudflare Workers API, Fly Machines API, AWS Fargate task-run) ship later as sibling packages.

### Process managers

| Manager                                                        | What it does                                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `bareManager({ command? })`                                    | Default. `nohup bun run start &`, pid file under `/var/lib/<appName>/`, logs to `/var/log/<appName>/`. Zero remote dependency. |
| `systemdManager({ user?, group?, execStart?, restart?, ... })` | Templated systemd unit pointing at `current/`, `daemon-reload` + `restart`. The production answer for VMs.                     |

A `ProcessManager` is just `{ reload, stop?, status? }`. Wrap PM2, supervisord, runit, or even `@absolutejs/runtime` — whatever your remote uses.

### Pipeline

The default Bun pipeline:

1. **prepare** — `mkdir -p releases/<id>/`
2. **upload** — `rsync` source → release dir (excludes `node_modules`, `dist`, `build`, `.git`, `*.log`, `.DS_Store`, `.env`, `.env.*` and `.deploy-meta.json` by default)
3. **install** — `bun install --production` in the release dir
4. **build** — if `package.json` has a `build` script, `bun run build`
5. **link** — `ln -sfn release current.next && mv -Tf current.next current` (atomic-ish swap)
6. **restart** — delegate to the configured `ProcessManager`
7. **verify** — HTTP / TCP / custom probe (when `verify` is set)

Replace any step by passing `steps: [...]` — the default is a normal array you can splice into.

### Verify

```ts
{ kind: 'http', url: 'http://localhost:3000/health', retries: 30, intervalMs: 1000, expectStatus: 200 }
{ kind: 'tcp',  host: 'localhost', port: 3000, retries: 30, intervalMs: 1000 }
{ kind: 'custom', check: async (ctx) => ctx.target.exec('myhealthcheck').then((r) => r.exitCode === 0) }
```

Default is `null` (no verify). Recommend always wiring one — a green deploy that nobody can reach is a yellow deploy.

### Release model

- The default prepare step refuses an existing release directory. Serialize operations per target. Every `deploy()` mints a new `releases/<YYYYMMDD-HHMMSS>/`.
- `current` points to the active release, which may be older after rollback.
- `rollback(releaseId)` re-points the symlink and restarts. A valid completed record for the selected ID is required. Restore or redeploy legacy releases without metadata before relying on them for rollback.
- `listReleases()` returns the sorted list.
- `prune({ keep: N })` keeps the newest N and the active release.
- Supplying `source.exclude` replaces the defaults. The scp fallback rejects filtered uploads. Use rsync, or explicitly pass an empty exclusion list for an already filtered staging directory.

## `@absolutejs/deploy/digitalocean` — provision-or-reuse from code (0.2.0)

Skip the click-through DO dashboard. `digitalOceanTarget(options)` looks
up a droplet by name; creates it via the v2 API if absent; waits for
`status === 'active'` + IPv4; waits for SSH; returns a `Target` ready to
hand to `createDeployer`.

```ts
import { createDeployer } from "@absolutejs/deploy";
import { digitalOceanTarget } from "@absolutejs/deploy/digitalocean";

const target = await digitalOceanTarget({
  token: process.env.DO_TOKEN!,
  name: "absolutejs-prod-1", // idempotency key
  region: "nyc3",
  size: "s-1vcpu-1gb",
  image: "ubuntu-22-04-x64",
  sshKeys: [process.env.DO_KEY_FINGERPRINT!],
  tags: ["absolutejs"],
  userData: "#!/bin/bash\ncurl -fsSL https://bun.sh/install | bash",
  onLog: (line) => console.log(line),
});

console.log(`droplet ${target.dropletId} at ${target.ipv4}`);

const deployer = createDeployer({ appName: "my-app", target });
await deployer.deploy({ source: { kind: "directory", path: "./build" } });

// Tear it down when you're done:
await target.destroy();
```

Idempotent by `name` — calling twice returns the same droplet, no
duplicates created. Pair with `cloud-init` user data to install Bun /
configure the deploy user / set up firewall rules on first boot, then
the deploy pipeline runs against an SSH-ready box.

Admin helpers: `listDigitalOceanDroplets({ token, tag? })` for
inventory; `destroyDigitalOceanDroplet({ token, id })` for cleanup
(404 is treated as idempotent success). Narrow `DigitalOceanClientLike`
interface so you can BYO `request(method, path, body?)` for retry /
observability — the bundled `createDigitalOceanClient(token)` is just
a sensible default.

## `@absolutejs/deploy/hetzner` — provision-or-reuse from code (0.3.0)

Same shape as the DigitalOcean adapter, Hetzner Cloud v1 API
mappings underneath. Hetzner-specific differences: locations
(`nbg1` / `fsn1` / `hel1` / `ash` / `hil`), server types
(`cx22` / `cpx11` / `ccx13` / …), labels (key-value, not array),
and public-net IPv4/IPv6 are independently toggleable.

```ts
import { createDeployer } from "@absolutejs/deploy";
import { hetznerTarget } from "@absolutejs/deploy/hetzner";

const target = await hetznerTarget({
  token: process.env.HETZNER_TOKEN!,
  name: "absolutejs-prod-1",
  location: "nbg1",
  serverType: "cx22",
  image: "ubuntu-22.04",
  sshKeys: [process.env.HETZNER_KEY_FINGERPRINT!],
  labels: { env: "prod", team: "platform" },
  userData: "#!/bin/bash\ncurl -fsSL https://bun.sh/install | bash",
});

const deployer = createDeployer({ appName: "my-app", target });
await deployer.deploy({ source: { kind: "directory", path: "./build" } });
await target.destroy();
```

Hetzner enforces unique server names per project, so the
idempotency contract is structural — `name` collisions never
happen. Admin helpers: `listHetznerServers({ token, labelSelector?
})` (Hetzner's `'env=prod'` / `'env in (prod,staging)'` syntax);
`destroyHetznerServer({ token, id })` (404 idempotent success).

## `@absolutejs/deploy/cloudflare` — DNS automation (0.4.0)

After provisioning a Target, point a hostname at its IP without
leaving the deploy script. `cloudflareProvider({ token, zoneId })`
implements the shared `DnsProvider` contract from
`@absolutejs/deploy/dns`.

```ts
import { hetznerTarget } from "@absolutejs/deploy/hetzner";
import { cloudflareProvider } from "@absolutejs/deploy/cloudflare";
import { ensureDnsForTarget } from "@absolutejs/deploy/dns";

const target = await hetznerTarget({
  /* … */
});
const dns = cloudflareProvider({
  token: process.env.CLOUDFLARE_TOKEN!,
  zoneId: process.env.CLOUDFLARE_ZONE_ID!,
});

// Idempotent — create or update so the A record points at target.ipv4.
await ensureDnsForTarget(dns, {
  name: "api.example.com",
  target,
  ttl: 60,
  proxied: false,
});
```

`upsert` is the canonical entry: finds by exact (name, type); skips
the API call entirely when the existing record already matches the
spec (no churn on TTL / proxied / comment agreement). Multiple
records sharing the same (name, type) throw with a "resolve
manually" message instead of silently picking one.

Auth uses Cloudflare API tokens with `Zone:DNS:Edit` scope (global
keys not supported). Pair with `provider.list({ name?, type? })`
for inventory, `provider.delete(id)` for tear-down (404 idempotent
success).

The same `DnsProvider` contract applies to other providers — Route
53 / DigitalOcean DNS / etc. follow next.

## `@absolutejs/deploy/tls` — Let's Encrypt automation (0.5.0)

The last step. After provisioning a Target and pointing DNS at it,
`issueCertificate(...)` drives the full ACME-DNS-01 flow against
Let's Encrypt: account registration, new order, DNS-01 challenge
via the same `DnsProvider` you used for DNS, polling, CSR
finalize, cert download. Then `installCertificateOnTarget(...)`
uploads the PEM files to the box.

Zero third-party ACME / JOSE deps — RFC 8555 implemented directly
against Bun's `crypto.subtle`. The audit surface stays in this
repo.

```ts
import { hetznerTarget } from "@absolutejs/deploy/hetzner";
import { cloudflareProvider } from "@absolutejs/deploy/cloudflare";
import { ensureDnsForTarget } from "@absolutejs/deploy/dns";
import {
  issueCertificate,
  installCertificateOnTarget,
  LETSENCRYPT_PRODUCTION,
} from "@absolutejs/deploy/tls";

const target = await hetznerTarget({
  /* … */
});
const dns = cloudflareProvider({
  token: process.env.CLOUDFLARE_TOKEN!,
  zoneId: process.env.CLOUDFLARE_ZONE_ID!,
});

// 1. Point DNS at the box.
await ensureDnsForTarget(dns, { name: "api.example.com", target, ttl: 60 });

// 2. Issue a cert via DNS-01.
const cert = await issueCertificate({
  domains: ["api.example.com"],
  dnsProvider: dns,
  email: "ops@example.com",
  directoryUrl: LETSENCRYPT_PRODUCTION,
  onLog: (line) => console.log(line),
});

// 3. Install on the box.
await installCertificateOnTarget(target, cert, {
  reload: "systemctl reload nginx",
});
```

For hosted platforms, customers can delegate only the ACME challenge instead
of granting access to their DNS account. Ask them to CNAME
`_acme-challenge.app.customer.com` into a validation zone you control, then
map the provider write while leaving propagation checks on the public name:

```ts
const cert = await issueCertificate({
  domains: ["app.customer.com"],
  dnsProvider: platformValidationDns,
  email: "ops@platform.example",
  mapDnsChallengeRecord: ({ domain }) =>
    `${stableDomainToken(domain)}.acme.platform.example`,
});
```

When a domain already points at your servers, HTTP-01 needs nothing else from
its owner. Publish the answer somewhere every server can read it, and give it
to whoever asks for `HTTP_CHALLENGE_PATH + token` on port 80:

```ts
const cert = await issueCertificate({
  domains: ["login.customer.com"],
  email: "ops@platform.example",
  httpChallenge: {
    publish: ({ token, answer }) => answers.save(token, answer),
    withdraw: (token) => answers.remove(token),
  },
});
```

A domain that does not prove itself throws `AcmeAuthorizationError`, whose
`problem` holds the authority's own code and explanation.

`generateAccountKey()` / `exportAccount()` / `importAccount()`
round-trip the ECDSA P-256 keypair + `kid` so cert renewals reuse
the same account (avoids Let's Encrypt's account-creation rate
limit). Persist the JSON; pass `account` back to subsequent
`issueCertificate` calls.

`installCertificateOnTarget`'s defaults:
`/etc/ssl/<domain>/fullchain.pem` + `/etc/ssl/<domain>/privkey.pem`,
mode `600`. Override `certPath` / `keyPath` / `mode` / `owner` /
`reload` as needed.

## `@absolutejs/deploy/env` — env-file sync + secret propagation (0.7.0)

The "universal place to rotate a key across the myriad of services"
loop. Composes with `@absolutejs/secrets`: that library handles the
in-process side (resolve, rotate, redact, in-process listeners);
this module handles the deploy-side (push values to remote env
files, atomic swap, conditional service reload).

```ts
import { createSecretBroker, inMemoryAdapter } from "@absolutejs/secrets";
import { hetznerTarget } from "@absolutejs/deploy/hetzner";
import {
  syncSecretsToDeployments,
  deploymentsUsing,
  type EnvDeployment,
} from "@absolutejs/deploy/env";

// One source of truth — the SecretBroker. Swap in whatever adapter
// (env, file, vault, etc.) makes sense for your team.
const broker = createSecretBroker({
  adapter: inMemoryAdapter({
    initial: {
      DATABASE_URL: "postgres://prod-db",
      STRIPE_KEY: "sk_live_old",
    },
  }),
});

// Each deployed service is one EnvDeployment.
const api = await hetznerTarget({ name: "api-1" /* … */ });
const worker = await hetznerTarget({ name: "worker-1" /* … */ });

const deployments: EnvDeployment[] = [
  {
    target: api,
    remotePath: "/etc/api.env",
    secretNames: ["STRIPE_KEY", "DATABASE_URL"],
    extras: { NODE_ENV: "production", PORT: "3000" },
    reload: "systemctl reload api",
  },
  {
    target: worker,
    remotePath: "/etc/worker.env",
    secretNames: ["DATABASE_URL"],
    extras: { NODE_ENV: "production" },
    reload: "systemctl restart worker",
  },
];

// First-time push (and every subsequent re-sync — idempotent).
await syncSecretsToDeployments(broker, deployments);

// Rotate STRIPE_KEY everywhere it's used:
await broker.rotate("STRIPE_KEY");
await syncSecretsToDeployments(
  broker,
  deploymentsUsing("STRIPE_KEY", deployments),
);
```

`broker.rotate()` updates the broker's underlying store + fires the
existing `onRotate` listeners (long-lived DB clients swap creds in
place). `syncSecretsToDeployments` propagates to every deployed box
that uses the secret, atomically rewrites the env file, runs the
reload command only if the diff was non-empty.

Format: standard `KEY=value` per line, sorted alphabetically (stable
diffs), values double-quoted when needed. systemd reads it via
`EnvironmentFile=`; Docker via `--env-file`; most shell start
scripts source it. The serializer rejects newlines in values + keys
that don't match `[A-Z_][A-Z0-9_]*`.

Best-effort fan-out: one broken target doesn't stop the rest. Each
result carries either `result: EnvSyncResult` or `error: Error`.
The operator inspects the array, fixes the broken target, re-runs —
re-runs are idempotent.

## Renewals — `renewCertificate` (0.6.0)

`issueCertificate` is one-shot; `renewCertificate` is the conditional
driver you wire to a cron / scheduled function. Reads the current
cert PEM, parses its `validTo`, and either returns `{ renewed: false
}` (cheap, no network IO) or runs the full issuance flow.

```ts
import {
  renewCertificate,
  installCertificateOnTarget,
  importAccount,
} from "@absolutejs/deploy/tls";
import { readFile, writeFile } from "node:fs/promises";

const currentCertificatePem = await readFile("./cert.pem", "utf8").catch(
  () => undefined,
);
const account = await importAccount(
  JSON.parse(await readFile("./account.json", "utf8")),
);

const result = await renewCertificate({
  currentCertificatePem,
  domains: ["api.example.com"],
  dnsProvider: dns,
  email: "ops@example.com",
  account,
  renewWhenDaysRemaining: 30, // default
});

if (result.renewed) {
  console.log(`renewed (${result.reason})`);
  await installCertificateOnTarget(target, result.certificate, {
    reload: "systemctl reload nginx",
  });
  await writeFile("./cert.pem", result.certificate.certificatePem);
  await writeFile("./key.pem", result.certificate.privateKeyPem);
} else {
  console.log(
    `still fresh — ${result.inspection.daysRemaining} days remaining`,
  );
}
```

Pair with `inspectCertificate(pem)` for status pages, expiry
alerts, and observability:

```ts
const info = inspectCertificate(certificatePem);
// { subjects, validFrom, validTo, daysRemaining, expired, issuer }
```

## DigitalOcean Droplet — first deploy (manual)

Assuming a fresh Ubuntu/Debian Droplet:

```bash
# 1. Install Bun on the Droplet (one-time):
ssh root@<droplet> 'curl -fsSL https://bun.sh/install | bash && ln -sf $HOME/.bun/bin/bun /usr/local/bin/bun'

# 2. Create a deploy user with sudo for systemctl (one-time):
ssh root@<droplet> 'adduser --disabled-password --gecos "" deploy && mkdir -p /home/deploy/.ssh'
ssh root@<droplet> 'cat >> /home/deploy/.ssh/authorized_keys' < ~/.ssh/id_ed25519.pub
ssh root@<droplet> 'chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys'

# 3. Now deploy:
bun run my-deploy-script.ts
```

The first run creates `/srv/<appName>/releases/<id>/`, drops a systemd unit at `/etc/systemd/system/<appName>.service` (if you're using `systemdManager`), starts the service, and probes. Subsequent runs just add a new release dir and swap the symlink.

## Streamed release artifacts

Control planes that activate a release through a remote host agent can use the
`@absolutejs/deploy/release-artifact` boundary instead of inventing archive and
integrity handling:

```ts
const artifact = await createReleaseArtifact({
  sourceRoot: workspace,
  excludeNames: [".env", ".env.*"],
  exclude: ["node_modules", "build", ".git"],
});

await upload(artifact.file.stream(), artifact.metadata);
await artifact.dispose();
```

`receiveReleaseArtifact` streams a bounded body to disk and verifies its exact
byte count and SHA-256 digest. `extractReleaseArtifact` rejects traversal,
links, and special entries before extracting a project with a root
`package.json`. Authorization, durable state, target selection, activation,
and traffic cutover remain control-plane responsibilities.

## Provider adapters (0.8.0)

Compute (`Target` via `createCloudTarget`):

- `@absolutejs/deploy/digitalocean` — droplets
- `@absolutejs/deploy/hetzner` — Hetzner Cloud servers
- `@absolutejs/deploy/linode` — Linode instances
- `@absolutejs/deploy/vultr` — Vultr instances

DNS (`DnsProvider`):

- `@absolutejs/deploy/cloudflare`
- `@absolutejs/deploy/digitalocean-dns`
- `@absolutejs/deploy/hetzner-dns`
- `@absolutejs/deploy/route53` — narrow client interface; BYO `@aws-sdk/client-route-53` via a 4-line shim, or hand-roll a SigV4 fetch client.

All compute adapters share the same `createCloudTarget` machinery
(find-or-create + wait-for-ready + wait-for-SSH + sshTarget wrap)
so adding a fifth provider is ~80 lines of glue. All DNS providers
implement the same `DnsProvider` contract (`list / find / create /
update / delete / upsert`) so swapping providers is a one-line
constructor change.

## What v0.9.0 does NOT include

- Fly Machines compute (different abstraction — ephemeral machines
  with app-scoped naming).
- A CLI front-end. Library is complete; the CLI is sugar.
- Bun installation on the remote — caller does it once, out of band.
- Multi-target / fan-out deploys (caller iterates).
- Zero-downtime port-swap (start new release on a fresh port, then nginx-reload). The default pipeline does stop-then-start; for true zero-downtime, replace the `restart` step.
- Secrets injection (use `@absolutejs/secrets` alongside, or set them as systemd `Environment=` lines).

## Health

`@absolutejs/deploy/health` has checks for `@absolutejs/health`. Nothing to
wire: every cloud and store client (DigitalOcean, Cloudflare, Hetzner and
Hetzner DNS, Linode, Vultr, GCP, App Store Connect, Google Play, ACME) gives
each call a 30-second deadline, unless the request carries its own `signal`,
and records its answers; cloud targets record provisioning; deployers record
each step of each release.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createDeployHealthChecks } from "@absolutejs/deploy/health";

const checker = createHealthChecker({ checks: createDeployHealthChecks() });
```

| Check | Watches | Fails |
| --- | --- | --- |
| `deploy_providers` | each provider's API answers | 3 in a row or half of at least 5; at once for refused credentials or a reached limit |
| `deploy_provisioning` | new servers: refused, never ready (timeout), never answering SSH (down) | 3 in a row or half of at least 5 |
| `deploy_releases` | the deployer's own steps (`prepare`, `upload`, `link`) and rollbacks | 3 in a row or half of at least 5 |
| `deploy_app_steps` | `install`, `build`, `restart`, `verify` and custom steps | only for a full or read-only disk; otherwise it warns, since it's usually the app's code |

A provider's 404 or 422 is an answer about the request and counts as working,
except a 4xx saying the account is at its limit (DigitalOcean's droplet limit,
Hetzner's `resource_limit_exceeded`), which is `quota`. A cancelled release
counts as neither. Each step is judged by itself, so a later success clears
it. Messages name providers, steps and outcome kinds only: never a token,
host, path or command output.

## Architectural role

- **`@absolutejs/runtime`** — in-process child-spawning. Use it INSIDE the deployed app for multi-tenant work; `@absolutejs/deploy` is what gets the app onto the box.
- **`@absolutejs/secrets`** — resolves credentials at request time. `deploy`'s `env` option is fine for boot-time config; secrets that rotate live in the secrets broker.
- **`@absolutejs/metering` + `/router`** — operate on the running app inside the deployed process; `deploy` doesn't touch them.

## License

BSL 1.1 with a named carveout for the hosted application-deploy / git-push-deploy / repo-to-URL category (Vercel, Render, Railway, Fly.io's deploy half, Netlify, Heroku, Cloud66, Coolify, Cloudflare Pages, Cloudflare Workers deploy, DigitalOcean App Platform, Azure App Service deploy, AWS Amplify Hosting, AWS Elastic Beanstalk, GCP Cloud Run deploy). See [LICENSE](./LICENSE). Change Date: 4 years from first release; Change License: Apache 2.0.

## Release readiness

Use `absolute doctor --deploy --production` for a local configuration review.
For a release review, call `inspectDeploymentReadiness` with the signed release
receipt, an independently pinned Ed25519 public key, the expected deployment
binding, artifact and diagnostics paths, migration status and the retained
rollback record. The signature covers the compact JSON of `receipt.signed`,
including artifact SHA-256 and byte length and the private diagnostics SHA-256.
Only include nonsecret configuration in the binding. A command proof alone
cannot provide those hashes. Save the returned summary privately and run
`absolute doctor --deploy --evidence deploy.json` within one minute.
See the [deployment review](https://github.com/absolutejs/doctor/blob/main/docs/deploy-review.md)
for a complete example and host responsibilities.

## Verified prebuilt deployments

Install `@absolutejs/deploy@0.37.0`, `@absolutejs/attest@^0.3.0` and
`@absolutejs/compliance@^0.13.0`. The last two are optional for the original
source pipeline. Use a dedicated absolute Linux root with trusted parent
directories, GNU utilities, Bun on PATH and a deployment user separate from
the app. Keep the releases, journal and current link writable only by the
deployer. Put mutable data, logs, PID files and secrets elsewhere.

```ts
import { sshTarget } from "@absolutejs/deploy"
import { createVerifiedDeployer } from "@absolutejs/deploy/verified"

const deployer = createVerifiedDeployer({
  target: sshTarget({ host: "app.example.org", user: "deploy",
    knownHosts: "/etc/deploy/known_hosts" }),
  rootPath: "/srv/catalog", appName: "catalog", organization: "acme",
  repository: "acme/catalog", environment: "production", targetId: "catalog-01",
  processManager, // supply reload and stop, bounded by host timeouts
  resolve: (id, action) => trustedStore.loadWithCurrentMigrationStatus(id, action),
  healthyRelease: async () => {
    const response = await fetch("https://app.example.org/ready", {
      signal: AbortSignal.timeout(10_000), cache: "no-store",
    })
    if (!response.ok) throw Error("Not ready")
    return (await response.json()).releaseId
  },
})

// Once, after the host authorizes the operator on a genuinely empty target
await deployer.deploy("r1", { firstDeployment: { operator, reason } })
await deployer.deploy("r2")
await deployer.rollback("r1")
```

Use a direct health endpoint on the selected instance that reports the ID
loaded by the running process. A proxy, the current symlink or an echoed
argument cannot establish that the new process started. The probe has a
60-second limit. For local deployments use `localTarget({root})`. For SSH
pin the host independently with `knownHosts`. Both rsync and scp support the
prebuilt upload. Use a trusted target and command environment.

### Evidence contract

Build a self-contained gzip tarball using `createReleaseArtifact` with
package.json, regular files and directories. Exclude secrets, symlinks, hard
links, special files and .deploy-meta.json. No target install or build runs.
If local outputs are unavailable or invalid, CI can build, check and sign a
fresh candidate. Use a new ID for different bytes. Never fall back to an
unchecked activation.

Implement `resolve(id, action)` on the trusted host. Return a fresh
`VerifiedEvidence` for each call, including standby and recovery. Authorize
the requested operation before returning. Pin keys, target and expected
context outside the submitted package. Retain all inputs for rollback.

- `archivePath` and `diagnosticsPath` point to the original archive and
  private logs on the controller. Keep diagnostic contents off the target.
- `receipt`, `trustedPublicKey`, `expected` and `migrations` follow
  `inspectDeploymentReadiness`. Sign the exact compact JSON of the expected
  binding plus `artifact: {bytes, sha256}` and `logsSha256` using Ed25519.
  Return the algorithm, signed object and base64 `signatureOfCompactJson`.
  Include Bun.version, process.platform and process.arch for the target.
  Return "not-required" or zero pending and failed migrations with
  rollbackCompatible true. Check the live database for each transition.
- `release`, `policy`, `verification` and `verifierPublicKey` are the
  [Attest target, policy and independent verifier receipt](https://github.com/absolutejs/attest#migrating-to-03).
  Use file, local or explicitly reviewed historical archive evidence.
  Bind the system to appName and the expected target to targetId. Compute the
  configuration and toolchain hashes from the intended deployment context.
  Preserve the original verification receipt across restarts. Keep builder
  and verifier signing keys separate. See the [executable example](tests/verified.test.ts).

### Migration and recovery

Stop other deployers and pruning jobs first. To adopt an existing active
release call `migrateCurrent(id, {operator, reason})` after verifying the
original archive and private diagnostics. The completed legacy record, files,
runtime and live release ID must match. This records a new admission.
Preserve any missing pre-activation evidence in Compliance. If the old files
cannot be verified, provision a separate empty root and switch traffic only
after verification.

A target lock serializes verified operations. Inspect .verified/events for
the attempt ID, receipt ID and outcome. Protect and back up this directory.
After an activation failure the previous release must pass admission again
before restoration, restart and a fresh health check. Failed first deployments
stop and unlink the candidate. Failed candidates are retained under .verified
for review. A successful recovery still rejects the original operation.

If recovery fails, inspect the live process, link and .verified/pending. After
repairing the cause use `retryRecovery(attemptId, {operator, reason})`.
A crashed controller may leave .verified-lock. Confirm no worker or remote
command remains before an operator clears that lock. Never run legacy
resume, rollback or pruning in parallel against this root. The host must
authenticate operator decisions and bound process-manager calls.

### 0.39 verified database releases

Use the server entry @absolutejs/deploy/verified. An explicit migrations value of `not-required` still works. Otherwise configure migrationAuthority on createVerifiedDeployer and pass candidateId and migrationAuthority to inspectDeploymentReadiness. Old pending counts alone fail. The authority must load an immutable runVerifiedMigration receipt from protected storage and independently verify its release, target, database, artifact, plan, operator approval, current schema, revision, expiry and writer hold. Its holdAndVerifyRecovery must keep writes paused and verify the previous app can use the current schema before any recovery. Renew expired evidence only through a reviewed run. Never silently change the declaration on rollback.

1. Use a durable per-database claim. Persist the operation and hold outside the business transaction. Fail closed on crashes, competing operators or lost acknowledgements. Supply restoreMigrationBackup with a private absolute directory and disposable isolated restore environment. PostgreSQL takes two libpq service names. MySQL takes a source login path matching its database name and a separate scratch login path. Use InnoDB only and exclude concurrent DDL. SQLite takes an absolute source filename and a dedicated scratch directory. The optional trusted command runner must enforce deadlines and exclusive output creation. Never restore untrusted SQL into a shared service. Protect backups, review retention and remove scratch databases separately.
2. For Neon, restoreNeonMigration creates a point-in-time branch. Track the name before dispatch. Wait for readiness and verify the branch, source position, schema and content before rehearsal. Keep independent backups outside the provider failure domain. A branch alone cannot recover a lost project.
3. Supply MigrationHost with bounded operations and verified read/write probes. Compare the restored inventory against independent evidence at the same position. Rehearse schema change, interrupted work and committed receipt replay on the copy. Check the exact result, including expectedDifference only if independently approved. An unchanged projection is the default. For online changes use Sync 4.12 reconcileOnlineMigration under the final fence. Rehearse again if the approved difference becomes stale.
4. Keep the writer hold through activation. Run transactional SQL on the locked connection, record the receipt there, and validate the new schema before commit. MySQL DDL can commit implicitly. Stage it separately on a shadow target with a durable cutover fence. Never treat it as rollback-safe DML. A failed canary, lost commit or unhealthy release requires review. Verify the current database, worker quiescence and the actual running release before releasing writes. Recover incompatible changes on an isolated copy and reconcile later writes before a reviewed switch. No automatic database restore.

## Managed recovery enrollment

Configure recoveryAuthority from @absolutejs/recovery on the host of runVerifiedMigration, inspectDeploymentReadiness and createVerifiedDeployer. Pin the complete project roster independently of release data. Always supply the authority when enrolled, even if the ledger is unavailable. Return failed or unknown state on uncertainty. Omitting the field selects legacy unenrolled behavior. Unhealthy or overdue protection blocks migrations before claim, before apply and before recording proof. Keep migration checks and the writer fence in place. Verified ordinary releases warn when protection is unhealthy. Rollback never activates a database restore.

### 0.40 migration

For enrolled projects use Recovery 0.3 managedRecovery and managedProject with contract 2 evidence. Stop old writers, review and re-archive all retained backups, verify a fresh full daily restore, run the weekly exercise and attest the offline key test before cutover. The host must supply the complete roster and enforce enrollment independently. Missing, stale or contract 1 evidence from an enrolled authority blocks migration. Ordinary deployment warns. Never remove the authority to bypass a failed gate.

## Reviewed disaster recovery

Use executeRecoveryStep and lookupRecoveryStep from @absolutejs/deploy/verified with the host's pinned Recovery 0.5 controller. This opt-in workflow is separate from application release rollback. Never invoke it automatically from a failed deployment. Retain existing artifact verification, health and migration checks.

Pass only a verified RecoveryStep and its approved challenge. Bind inspect to the current controller revision and frozen comparison. The host checks the exact application artifact, isolation, old writer hold, DNS authority and two independent operators. Map execute to Cutover.execute and enforce a single controller claim, with no client retries. Persist the challenge and action in the protected host ledger. Lookup must independently match the claimed and completed revisions with the same challenge and action. It requires read permission even after approval expiry.

A routed result still requires DNS confirmation, independent traffic and application probes and a separate two-person release challenge. On review use lookup only, keep writes held and resolve the uncertain controller operation with independent evidence. Rollback needs a new freeze, inventory, comparison and approvals. Never overwrite the original environment.
