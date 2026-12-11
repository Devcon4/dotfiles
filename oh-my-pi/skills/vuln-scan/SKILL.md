---
name: vuln-scan
description: Run a local FOSS vulnerability scan of a repository — dependency/package CVEs (npm, NuGet, Go, PyPI, crates, Maven, RubyGems, Packagist), SAST, committed secrets, IaC/Dockerfile misconfiguration, and container images — then triage the findings into a package-upgrade plan. Use when asked to scan a repo for vulnerabilities, check dependencies for CVEs before pushing, audit packages, find committed secrets, get a security report, or preview what Veracode/Defender/Harbor will flag. Wraps trivy, osv-scanner, semgrep, gitleaks, hadolint, grype plus ecosystem-native auditors (npm audit, dotnet list, govulncheck, pip-audit, cargo-audit) behind one runner that emits normalized JSON.
---

# vuln-scan

One runner, `skill://vuln-scan/scan.sh`, drives every scanner and normalizes the
output into a single findings array. Prefer it over invoking scanners ad hoc: the
value is in the normalization and de-duplication, not in the individual tools.

```bash
~/.omp/agent/skills/vuln-scan/scan.sh --install          # user-local, no sudo
~/.omp/agent/skills/vuln-scan/scan.sh                    # scan cwd's repo
~/.omp/agent/skills/vuln-scan/scan.sh --repo /path --phases deps,secrets
~/.omp/agent/skills/vuln-scan/scan.sh --image myapp:latest --fail-on HIGH
```

The `/scan` slash command (extension `vuln-scan.ts`) is the interactive front end
and spends no model turn. It opens a fullscreen view **immediately** and scans
inside it: a scanner board with per-tool spinners, and findings appearing as each
scanner publishes them. Navigation and filtering work throughout, so the wait is
never dead time. When the run finishes the same view becomes the browser and a
coloured digest is posted to the transcript (expandable to the full report).

| command | does |
|---|---|
| `/scan` | live scan view, then the browser + a transcript digest |
| `/scan view` | browse the last scan — no rescan |
| `/scan diff` | new vs gone since the previous run in this repo |
| `/scan triage` | scan, then hand findings to the model to sort must-fix from noise — **the only subcommand that costs a model turn** |
| `/scan check` | scanner versions, or `MISSING`; read-only, ~2s |
| `/scan install` | fetch missing scanners into `~/.local/bin`, no sudo |

Keys: `tab` packages/findings · `s` severity floor · `p` phase · `e` ecosystem
(`app` excludes base-image OS packages and is the default) · `/` search · `enter`
detail · `space` select · `*` select all shown · `-` clear · `f` hand the
selection to the agent · `c` scanner check · `i` install missing (confirms first)
· `?` help · `q` quit, or cancel while scanning. `?` documents all of this
in-view, so the subcommands are discoverable without reading this file.

## Handing findings to an agent

`f` composes a brief from the selected packages (or the row under the cursor) and
starts a turn with it. It deliberately does **not** apply the fix, because the
correct action differs per row and a blind version bump breaks builds:

- direct dependency → bump the manifest;
- transitive → find the parent (`dotnet nuget why`, `npm ls`) and bump *that*, or
  remove it when it is dead (`tslint` pulling `js-yaml` + `brace-expansion` is
  two CVE clusters behind one obsolete devDependency);
- `Microsoft.NETCore.App.*` and every `os` row → **not a package edit at all**,
  they live in the container base image and are fixed by a base-tag bump.

The brief therefore carries scope, direct/transitive, advisory ids, the manifests
each package was seen in, npm dependency paths where the package could not be
hoisted, and those constraints spelled out.

Two implementation constraints worth knowing before changing the UI:

- A command handler that awaits the subprocess paints **nothing**: widget and
  status updates do not reach the screen until it returns. Only a live component
  calling `tui.requestRender()` animates. Hence view-first, scan-inside.
- Cancellation signals the process **group** (`--progress` scans are spawned
  detached), and scan.sh traps TERM to kill its parallel jobs. Killing the bash
  pid alone orphans every scanner still running.

`--progress` makes the script emit `@@VS`-prefixed NDJSON events on stderr:
`init` (planned tool list, so all scanners show as queued up front), `start`,
`done` (with `seconds`, `count`, and the `file` holding that tool's normalized
findings), `phase`, `result`. A supervising UI MUST use those rather than parsing
the human log lines.

## Output

Written to `~/.local/state/vuln-scan/<repo>/<timestamp>/`, with `latest`
symlinked to the most recent run:

| file | contents |
|---|---|
| `findings.json` | flat array, one object per finding, normalized |
| `summary.json` | counts, `fix_plan` (one row per package), `top` (non-dependency findings) |
| `report.md` | human-readable report |
| `raw/` | untouched scanner output — cite this, never paraphrase from memory |

Finding schema: `tool`, `phase` (`deps`/`sast`/`secrets`/`iac`/`image`),
`severity` (`CRITICAL`…`INFO`), `id`, `title`, `file`, `line`, and for
dependencies `ecosystem`, `package`, `version`, `fixed`, `scope` (`prod`/`dev`),
`direct`, `local_only`.

## Phases and what each tool is for

| phase | tools | catches |
|---|---|---|
| `deps` | trivy fs, osv-scanner, + native: npm audit, dotnet list, govulncheck, pip-audit, cargo audit | CVEs in declared and transitive packages |
| `sast` | semgrep (packs per detected language) + Roslyn security analyzers (.NET) | injection, weak crypto, unsafe deserialization, hardcoded creds |
| `secrets` | gitleaks (history **and** worktree), trivy secret | committed credentials, keys, tokens |
| `iac` | trivy config, hadolint | Dockerfile, compose, k8s, Terraform, Helm misconfiguration |
| `image` | trivy image, grype | OS-package and runtime CVEs in a built image |

All five phases run by default. The `image` phase discovers its own targets, so it
costs nothing on a repo that has no container:

1. the **runtime base image** of the repo-root Dockerfile — the last `FROM`.
   Earlier stages are build tooling (sdk, node) that never ships, and nested
   `docker/<service>/dockerfile` files are dev-environment infrastructure; pass
   `--all-dockerfiles` to include them in both discovery and the Dockerfile lint.
2. images already **built from this project** locally (`<repo>` or `<repo>-<repo>`).

A discovered image that is not present locally is skipped rather than pulled, so a
routine scan never triggers a surprise registry download; `--pull` opts in.
`--image REF` names one explicitly (always scanned), `--image auto` forces
discovery alongside explicit refs, and `--sbom` writes a CycloneDX SBOM per image.

Scanning the base image *and* the built image is deliberate: comparing them
separates "the base tag is stale" from "our own layers introduced this", which is
the difference between a one-line tag bump and a real code change. Harbor's
registry-side Trivy scan covers the pushed artifact; this previews that verdict
before you push.

Generic and native auditors both run for a reason: trivy/osv read lockfiles
uniformly across ecosystems, while native auditors resolve the real dependency
graph. On a Python project pip-audit finds transitive packages that appear in no
requirements file at all; `govulncheck` further reports whether a vulnerable
symbol is actually *reachable*, which is the only tool here that can downgrade a
finding on evidence rather than opinion.

Conversely, `dotnet list --vulnerable` names advisories but withholds fix
versions; trivy reads the `*.deps.json` in build output and supplies them. So for
.NET, **build first**, then scan — otherwise the fix column is empty.

## SAST: why these two, and what was rejected

Semgrep OSS is a single-file syntactic matcher — cross-file and interprocedural
taint analysis is the paid Pro engine. On a 1168-file .NET + Angular repo its
community packs produced 5 findings, so it cannot be the only SAST tool.

Roslyn security analyzers close most of that gap for C# at zero install cost:
they ship inside the .NET SDK and run during compilation with full symbol
information. `roslyn.props` (injected via `-p:CustomBeforeMicrosoftCommonProps`,
so the repo is never edited) enables `AnalysisModeSecurity=All` with
`AnalysisMode=None`, i.e. the CA2100/CA3xxx/CA5xxx security rules and no style
noise. Measured on the same repo: **18 findings vs semgrep's 5**, including six
raw-SQL construction sites semgrep missed, and independent agreement with semgrep
on a seventh. Severity: CA3xxx (the analyzer traced a taint path) is HIGH,
everything else is MEDIUM because CA2100 is explicitly a *review* rule.

Two constraints this imposes: analyzers only run when the compiler runs, so the
scan does a `-t:Rebuild`; and that build is redirected to a throwaway root
(~325 MB per solution, deleted afterwards) so it neither invalidates the
developer's incremental state nor bloats the scan output. `--no-roslyn` skips it
where the rebuild is too slow to tolerate.

Rejected after measuring, not on principle:

- **SonarAnalyzer.CSharp** (free, LGPL) — 782 warnings on a *single* project, of
  which **zero** were security-category: S3236/S112/S2325/S1125 maintainability
  noise. Its injection rules are taint-based and live in SonarQube server
  (Developer Edition+), not the NuGet analyzer. A code-quality tool, not a
  security scanner; usable here only behind a rule allowlist.
- **eslint-plugin-security** — 29 findings on `client/src`, 27 of them
  `detect-object-injection`, which fires on any `obj[key]` with a variable key
  and is near-100% false positive in Angular code. Unique real yield: 2 ReDoS
  findings. Not worth ~50 MB of tooling plus the repo's "no ESLint config"
  convention; if wanted, run it with a skill-local flat config and
  `--no-config-lookup` so the repo gains no ESLint footprint, with
  `detect-object-injection` off and `no-unsanitized` on (0 hits today — that is
  the DOM-XSS regression guard worth keeping).
- **Security Code Scan** — was the .NET security analyzer of choice; effectively
  unmaintained and without current-SDK support.
- **CodeQL** — best taint analysis available, but its licence permits only
  open-source/research use. Do not run it on a private repo.

## Language coverage

Ecosystems are detected from tracked files; native auditors and semgrep language
packs are selected accordingly, so the same command works on any repo.

- Lockfile CVEs, every ecosystem trivy/osv support: npm, NuGet, Go, PyPI,
  crates.io, Maven/Gradle, RubyGems, Packagist, Pub, Conan.
- Native auditors: npm (`npm audit`), .NET (`dotnet list`), Python (`pip-audit`,
  including `uv export` of `uv.lock`), Go (`govulncheck`), Rust (`cargo audit`).
- Python tooling always goes through `uv` — `uv tool install --python 3.13`.
  Never distro pip or a hand-rolled venv; pip-audit needs an interpreter with
  `ensurepip`, which distro pythons frequently split into a separate package.
- A target directory does not have to be a git repo. Without git you lose only
  history secret-scanning and gitignore-based triage.

## Triage rules

Apply these before reporting; a report nobody trusts gets ignored.

1. **Uncommitted secrets are not leaks.** A gitleaks/trivy secret hit in a
   gitignored file (local dev certs, cached auth tokens) is marked
   `local_only: true` and excluded from the headline counts. A hit in git
   *history* is the real finding — rotate the credential, because rewriting
   history does not un-leak it.
2. **Separate `prod` from `dev` scope.** A CVE in a test-only or build-only
   package is not a shipped vulnerability. It still gets reported, because
   commercial scanners flag it and someone will ask.
3. **Report the fix, not just the CVE.** `fix_plan` gives one row per package
   with the highest fix version across its advisories, on the installed
   version's major line — never propose a fix that is a downgrade.
4. **Two tools agreeing is not two findings.** Rows are de-duplicated across
   ecosystem spellings (`pypi`/`PyPI`, `golang`/`Go`) and version formats
   (`v1.6.3`, `5.1.0` vs `5.1`).
5. **Semgrep community rules are noisy on generated and vendored code.** Confirm
   a SAST finding by reading the cited line before repeating it as fact.

## Options

```
--repo PATH        repo or directory to scan (default: git toplevel of cwd)
--out DIR          output directory
--phases LIST      deps,sast,secrets,iac,image (default: all five)
--image REF        image to scan (repeatable); "auto" forces discovery
--pull             allow discovery to include images not present locally
--sbom             write a CycloneDX SBOM per scanned image
--all-dockerfiles  lint/discover from every Dockerfile, not just the repo-root one
--skip PATH        repo-path prefix to exclude, and substring-matched against image
                   refs (repeatable; or $VULN_SCAN_SKIP, colon-separated)
--fail-on SEV      exit 1 when a surviving finding is >= SEV (CI gate)
--no-restore       do not run `dotnet restore` when the assets file is missing
--install          install missing scanners into ~/.local/bin
--check            print scanner availability
```

## Deliberate exclusions

- **CodeQL** — deepest FOSS taint analysis, but its licence permits only
  open-source/research use. Do not run it on a private repo.
- **Snyk / commercial CLIs** — account-bound, telemetry-bound, not FOSS.
- **checkov** — overlaps trivy config; add it only when you need policy-as-code
  with custom policies.
- **DAST (OWASP ZAP baseline)** — different tier: needs a running app, not a
  repo. Worth adding as a separate task, not to this scan.
- **Third-party security "skill" packs** — several exist publicly; they are
  prompt files that run shell commands, and SKILL.md prompt-injection is a known
  supply-chain vector. Read anything you import from a marketplace.
