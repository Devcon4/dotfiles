---
name: containerize-strix
description: "Runbook for taking a Centeva RPS application from IIS/Octopus to a hardened Linux container with per-branch dynamic deploys on the strix cluster, the way RAS runs. Use when asked to containerize an app, set it up 'like RAS', add strix dynamic deploys, or write the investigation, proposal and specs for that work. Covers the document workflow, the two execution phases (run locally hardened, then ci/ and gitops files), the default decisions to propose, the known pitfalls, and the gates."
argument-hint: "The app to containerize, e.g. 'containerize ../oversight like RAS'"
---

# Containerize an RPS app for strix

This is the process used to take ROP from IIS to RAS-style per-branch instances on strix.
Follow it for the next app. Read `skill://scratch-docs` first; this runbook assumes its
lifecycle, templates, review board contract and lead/implementer/oracle execution. Read
`skill://plain-voice` before writing anything a human reads, `skill://adr` before touching
ADRs, and `skill://gh-writing` before suggesting a commit.

## Reference implementations

- **RAS** (`/home/dev/code/ras`) is the target. Every deviation from RAS needs a stated reason.
- **ROP** (`/home/dev/code/rop`) is the second worked example, done with this runbook. Its
  committed outputs are the fastest template for an app with IIS still in service:
  `dockerfile`, `.dockerignore`, `docker-compose.yml` (`rop`, `keycloak-rop`, `rustfs-rop`,
  `rustfs-rop-init`), `server/src/ROP.Application/Config/*.cs`,
  `server/src/ROP.Data/{DataServiceExtensions,DatabaseUpdateExtensions,SeederConfig}.cs`,
  `ci/deploy/**`, `ci/pipelines/**`, `documentation/adr/0002`, `0003`, `0005`,
  `documentation/deployment-configuration.md`.
- **MDM** is not a model: it runs as root, its probes hit paths it does not map, and its
  ResourceSet cannot render before a first build. Borrow only its `Seeder:DevOnlyUsers` name
  and its compose app-service shape (host networking).
- **StrixGitops** (`/home/dev/code/StrixGitops`): the only per-app artifact is
  `cluster/projects/<app>/` plus one line in `cluster/projects/kustomization.yml`.

## Hard rules

Pass these verbatim to every subagent.

- No mutating git commands of any kind, and no writes inside `.git`. Print the git commands
  for the dev, each as one PowerShell-safe line.
- Nothing leaves this machine. No `kubectl` writes, `helm`, `flux`, `tkn`, `talosctl`, and no
  requests to `*.strix.centeva.dev` during execution. Read-only `kubectl get` with the default
  readonly kubeconfig is allowed during the investigation only. `docker run`, `docker
  compose` and local `kustomize build` are fine. `kind` is allowed but not needed.
- Never run `docker compose down -v` in an RPS repo: the shared `rps` project's `db_data`
  volume holds the dev's databases. Smoke runs use throwaway catalogs, dropped afterwards.
- Never run GitVersion with build-agent environment variables (`GITHUB_ACTIONS`,
  `GITHUB_REF`, and similar). In that mode it creates local branches, rewrites `.git/config`
  and switches HEAD, and inside Docker it does so as root. Run it with
  `--user "$(id -u):$(id -g)"`, `/nocache`, on the current branch only.
- `dotnet run` from the project folder lets `Centeva.DatabaseMaintenance` rewrite the tracked
  `appsettings.json`. Make the file read-only for the run, or run the container instead.
- No new code comments beyond toolchain markers, published doc text, or a one-line WHY. No
  TODO/FIXME. No secrets in files beyond the throwaway local values the repo already commits.

## Workflow

```mermaid
flowchart TD
  A[Capture the ask] --> B[Investigation: 4 scouts]
  B --> C[Proposal draft]
  C --> D[Pitch check with dev]
  D --> E[Review board, medium]
  E --> F[Dev answers Qs, D- entries]
  F --> G[Phase 1 spec: run locally, hardened]
  F --> H[Phase 2 spec: ci/ and gitops files]
  G --> I[Execute phase 1: lead + implementers + oracles]
  I --> J[Browser smoke of the compose site]
  J --> K[RAS parity review, align unit]
  K --> L[Execute phase 2: static validation only]
  L --> M[Hand dev the commit and deploy steps]
```

### 1. Capture the ask

Write down the dev's own list of known items verbatim. Treat each as a hypothesis: on ROP,
four of the dev's items were already done or lived somewhere else than stated.

### 2. Investigation (`docs/scratch/containerize-strix.investigation.md`)

Use the repo's scratch folder (`docs/scratch/` or `documentation/scratch/`). If it has none,
add `<folder>/scratch/*` and `!<folder>/scratch/AGENTS.md` to `.gitignore` and copy the
scratch `AGENTS.md` from ROP.

Fan out four read-only scouts at once:

| Scout | Covers |
| --- | --- |
| App server audit | Every dev item verified with `file:line`; then every container blocker: filesystem writes, Data Protection, Windows-only APIs and packages, auth mode, hardcoded hosts, storage and secrets (key names only), seeder and migration path, Hangfire init and timezone, static files and fallbacks, CORS, health, version, logging sinks, telemetry. Ends with the startup sequence as it is today |
| RAS reference | Dockerfile anatomy, Program.cs order, Config/*.cs, health, seeding, app-config endpoint, `ci/deploy` and `ci/pipelines` inventory with substitution vars, gotchas in RAS docs |
| Strix wiring | End-to-end flow from PR to instance to teardown, cluster artifacts per app, secrets per app (key names), what the live cluster shows (readonly `kubectl get` only) |
| Client and build | Angular output path and production config, app-config consumers, version display, node version, feeds, legacy .NET Framework projects, GitVersion config, e2e presence, Keycloak realm delta |

Record branches `B*` for the dev's items and `A*` for blockers found on top, each with probe,
result and verdict. Verify any surprising scout claim yourself (a GET against `ras-develop`,
a `kubectl logs` read, the package source in `/home/dev/code/Centeva.*`).

### 3. Proposal (`containerize-strix.proposal.md`)

One recommended path: copy RAS. Start from the default decisions below and the pitfall list,
mark which ones the code shows apply, and turn every real fork into a numbered question. Do
the pitch check before the board.

### 4. Review board

Medium board, in parallel: fact check, implementer, runtime walker, deletion, pitch editor,
with the scratch-docs reviewer contract. Put the board brief in `local://`. Aggregate into
`containerize-strix.findings.md`, disposition every row, revise, then present. Re-run only the
affected lenses after each dev ruling, plus a fix-verification pass.

### 5. Dev decisions

Every answer becomes a `D-n` entry in the proposal. Expect rulings mid-execution too; record
them the same way and amend the specs.

### 6. Specs: two phases, two files

- `containerize-strix-local.spec.md`, **phase 1: the container runs locally and hardened**.
  Every app-side change, the image, the compose app service and local Keycloak, docs for local
  use. Gate below.
- `containerize-strix-deploy.spec.md`, **phase 2: ci/ and gitops files only**. Deployment
  manifests, pipelines, the StrixGitops project, strix docs. Validated locally, never deployed.

Run an implementer dry run on each spec before execution. On ROP it caught a missing NuGet
package, a JSON casing break, two impossible acceptance greps, and a stale README procedure.

### 7. Execute phase 1

One `lead` for the spec; it spawns an `implementer` per unit and an `oracle` per unit and for
the gate. Units in one wave must not share files.

Phase 1 gate (adapt names):

1. Build gate: `dotnet build` 0 errors, all tests pass, client production build and unit tests
   pass, no pending EF model changes.
2. Run as Production on a fresh throwaway catalog: seed finishes before Kestrel listens; both
   health endpoints `Healthy`; dev users seeded; anonymous unknown `/api/*` returns 401; the
   app-config endpoint returns camelCase JSON with the right auth mode and version; `/metrics`
   has no `/health` samples; recurring jobs carry the intended timezone; a second start
   works; tracked `appsettings.json` unchanged.
3. Audit: first start adds all triggers, second start leaves them unchanged; dual-table
   `Audit` and `AuditDetail` with the FK; no triggers on Hangfire tables; one audited write
   produces rows in both.
4. Image: builds; non-root uid; no private keys, no source maps, no curl; runs with
   `--read-only --tmpfs /tmp --tmpfs /home/app/.aspnet --cap-drop ALL --security-opt
   no-new-privileges`, healthy, serves `index.html` and real JavaScript, JSON logs with only
   expected errors.

### 8. Browser smoke of the compose site

The gate does not replace this. On ROP the gate passed while every export returned 500.
Bring up `docker compose --profile keycloak --profile app up -d --build`, sign in through the
local Keycloak in a browser, and:

- Walk every client route as the admin user.
- Click every Generate, Export and Publish action; then list the buckets and confirm the
  files landed. Call the API with a token where the UI cannot reach an action on an empty
  database.
- Edit a record and confirm `Audit` and `AuditDetail` rows.
- Sign in as the non-admin and the disabled user and confirm the admin routes and
  `/unauthorized` behave.
- Read the container's logs for any error besides the expected write-back one.

### 9. RAS parity review

After phase 1, spawn a `reviewer` that compares the app's program and host setup with RAS
area by area and judges each deviation: justified (cite the decision or constraint), align,
or app-better. Turn the align items into one unit, run it, and re-run the gate. Copy the
review into the proof folder.

### 10. Execute phase 2

Same lead pattern. Gate is local only: `kustomize build ci`, `ci/deploy/base` and
`ci/deploy/infra` render; every YAML document parses; every `taskRef` resolves to a local
task or a shared task in `StrixGitops/cluster/infrastructure/tekton/tasks/`; the test-suite
commands run locally and their result files parse; a rename-normalized diff against RAS has
every hunk explained by the spec.

### 11. Hand-off

Give the dev: the git commands (a feature branch, `git add -A` then `git reset` on files that
are theirs, a one-line commit subject), the StrixGitops commands that add only
`cluster/projects/<app>` and the kustomization line (that repo has many untracked credential
files), and the deploy steps: merge `ci/` to `develop`, OpenBao `secret/<app>` keys
(`dev-password`, `api-token`), the Bitbucket webhook to `/hooks/<app>-pr`, confirm the deploy
key can push tags. Then hand over the open items list.

## Default decisions to propose

Each needs the dev's confirmation as a `D-` entry; these were ROP's rulings.

- IIS/Octopus keeps running during the transition; app changes stay host-neutral; Octopus
  changes happen outside the work but must land before the next IIS release.
- Migrate and seed before Kestrel listens (RAS), with a retry. No separate migration path, no
  efbundle.
- Storage is S3 everywhere. Every storage the app has gets its own bucket, including publish
  targets. Locally RustFS with a one-shot `aws-cli` init that creates the buckets; per
  instance one `ObjectBucketClaim` per storage. No `disk://` paths.
- Upgrade to the latest `Centeva.DatabaseMaintenance` and `Centeva.Auditing`. Check for a
  teammate's open branch doing the same and match its package lines so the two merge cleanly.
- Leave the `Centeva.DatabaseMaintenance` `appsettings.json` write-back alone; every instance
  logs one error per boot until the package is fixed for all apps.
- Fresh databases scaffold from migrations alone; instances never restore backups. Fix any
  migration gap with EF builder operations, not raw DDL.
- Recurring jobs pinned to `Eastern Standard Time`, plus `TZ=America/New_York` on the
  container; UTC later.
- Bitbucket with Tekton. Keep RAS's build pipeline whole, including its "Strix deployment" PR
  comment, and take MDM's `cancel-runs` step in the destroy pipeline (runs as `tekton-enqueue`).
  A PR test pipeline that runs only the suites the app has, one row per kind of test
  (`csharp-unit`, `angular-unit`, `integration`, `functional`, `e2e`), never one row per project,
  with a Duration column; functional and e2e rows plug in later.
- Metrics and tracing as in RAS's `TelemetryConfig`, PodMonitor included.
- Keycloak on strix: the shared `develop` realm with app `KeycloakClient`s and a per-namespace
  `KeycloakClientRedirect`. Never a per-instance realm. Correct any ADR that says otherwise
  with a new record.
- Compose gains an app service (profile `app`, host networking, hardened) and the per-app
  Keycloak service, so the dev can browse the container locally.

## Pitfalls found on ROP

Check each against the new app; most will recur.

**Startup and data**
- Hangfire's `JobStorage` resolved (dashboard mapping, scheduler) before the database update,
  so a fresh catalog cannot boot. Move the update first.
- A seeder that calls `StopApplication()` on failure stops the host even after the retry
  succeeds. Remove it and let the exception reach the retry.
- `SqlServerRetryingExecutionStrategy` needs `ChangeTracker.Clear()` per attempt and extra
  error numbers 18456 and 1222, because Corvus creates the catalog and login while the pod
  starts.
- Dev users seeded only under `IsDevelopment()`: nobody can sign in to an instance. Add
  `Seeder:DevOnlyUsers`.
- An `Init` migration that still creates the single-table `Audit` while the model and triggers
  are dual-table: every audited write fails on a fresh catalog. Fill the conversion migration
  with builder operations (rename old, create new, copy only if rows exist, drop old).
- `AuditIgnore` schema casing different from Hangfire's `SchemaName`: audit triggers land on
  Hangfire tables and Hangfire errors every 15 s. Use one constant, and also ignore the old
  casing existing databases carry.
- `AddDbContextCheck` needs `Microsoft.Extensions.Diagnostics.HealthChecks.EntityFrameworkCore`.

**HTTP pipeline**
- `UseRouting()` after `UseFileServer()` lets a static `app-config.json` win over the
  endpoint. Move routing first, and replace any regex SPA fallback that also matches `.js`
  files with `MapFallback("/api/{**path}", NotFound)` plus default `MapFallbackToFile`.
- A PascalCase global JSON policy breaks the app-config endpoint unless it uses explicit
  camelCase serializer options.
- Health endpoints and `/metrics` need `.AllowAnonymous().DisableHttpMetrics()`.
- Do not hand-port IIS `Web.config` headers into middleware; RAS sets none and IIS still sends
  them.
- The dashboard's server-side OIDC sign-in needs `ASPNETCORE_FORWARDEDHEADERS_ENABLED=true`
  behind the gateway.

**Storage**
- The S3 provider closes the stream it is given. Code that writes one `MemoryStream` to two
  paths and rewinds it fails with `ObjectDisposedException`. Write from a fresh stream per
  call.
- Publish targets that differ only by Prod/Test write the same keys; each needs its own
  bucket.

**Configuration and logging**
- Instance config must set `Auth:Authority`, `Auth:Audience` and `Auth:ClientId`; the app
  throws without them. Check the app's real connection-string key names before copying RAS's.
- `OTEL_RESOURCE_ATTRIBUTES` with `$(K8S_POD_NAME)` must be a container `env` entry after the
  `K8S_POD_NAME` fieldRef, not a ConfigMap key.
- `WithMachineName` in config needs `Serilog.Enrichers.Environment`; take RAS's
  `Microsoft`/`System` Warning overrides and log EF retries at Warning.
- Committed local `sa` connection strings and localhost CORS belong in
  `appsettings.Development.json`.

**Image and compose**
- `certs/` holds the mkcert private key for local Keycloak. `.dockerignore` must admit only
  `certs/*.crt` and `.gitkeep`. To trust local Keycloak from the image, copy the mkcert root
  CA (`/mnt/c/Users/<user>/AppData/Local/mkcert/rootCA.pem`) into `certs/` as a `.crt`; the
  localhost certificate pair can come from a sibling app's `certs/`.
- The app's realm export must list the compose app's origin and `/signin-oidc` redirect.
  Keycloak's `all` client scope is created over the admin API after import; per-app
  `setup.ps1` scripts may not run under WSL.
- Angular production configs sometimes leave optimization off and source maps on.
- Legacy .NET Framework projects outside the solution only need excluding from the build
  context.
- Pass `BUILD_VERSION` or the local container shows version `0.0.0`.

**CI files**
- A row can cover several test projects: give each project its own `LogFileName` in one
  results directory and have `ci-status.sh` sum every `.trx` in it. `LogFilePrefix` names files
  by timestamp, which can collide.
- Inside a Tekton param value, avoid `$(...)` command substitution; use parameter expansion.
- VSTest projects take `--logger trx`; RAS's MTP flags do not apply.
- An empty `secretRef.name` is rejected by Kubernetes even with `optional: true`; remove the
  `envFrom` instead.
- Drop RAS's functional and e2e tasks, triggers and `finally` cleanup when the app has no
  such suites, or the pipeline references missing tasks.
- Word-anchor any `ras` grep (`infrastructure` matches).
- Gitflow apps need a `release` branch block in GitVersion with the `feature` catch-all
  excluding `release-`.

## Things the dev decides, not you

Ask when the code shows a real fork: whether IIS stays, local S3 server choice, timezone,
package upgrades that overlap a teammate's branch, what to do with data-shape bugs that
predate the work, and anything that changes what an existing environment sees. Never apply
anything to strix and never commit.
