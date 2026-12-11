#!/usr/bin/env bash
# vuln-scan — local FOSS vulnerability scan for polyglot repos (npm + .NET + containers + IaC).
#
# Writes under --out:
#   findings.json  normalized findings, one flat array (schema documented in SKILL.md)
#   summary.json   counts + dependency fix plan (consumed by the /scan extension)
#   report.md      human-readable report
#   raw/           untouched scanner output, kept for auditing a claim
#
# Exit status is 0 unless --fail-on SEV is passed and a finding at or above SEV exists.
# Scanners themselves exit nonzero merely for having findings, so `set -e` is deliberately off.

set -uo pipefail
export PATH="$HOME/.local/bin:$PATH"

SELF_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
SEV_ORDER="INFO LOW MEDIUM HIGH CRITICAL"

usage() {
	cat <<'EOF'
usage: scan.sh [options]

  --repo PATH        repo to scan (default: git toplevel of cwd)
  --out DIR          output dir (default: ~/.local/state/vuln-scan/<repo>/<timestamp>)
  --phases LIST      comma list of deps,sast,secrets,iac,image
                     (default: all five; the image phase self-discovers targets and
                     is a no-op when none are present locally)
  --image REF        container image to scan; repeatable; implies the image phase.
                     "auto" discovers them (Dockerfile FROM bases + this project's
                     local images); the image phase does this when given no REF.
  --pull             let discovery include images not present locally
  --sbom             write a CycloneDX SBOM per scanned image
  --all-dockerfiles  lint and discover from every Dockerfile, not just the repo
                     root one (nested Dockerfiles are usually dev-env only)
  --skip PATH        repo-path PREFIX excluded from scanning; repeatable. Also
                     substring-matched against image refs, since an image name has
                     no path to prefix (--skip docker/keycloak vs --skip keycloak)
                     (also read from $VULN_SCAN_SKIP, colon-separated)
  --no-restore       do not run `dotnet restore` when the assets file is missing
  --no-roslyn        skip the .NET Roslyn security analyzers (they need a rebuild,
                     which is the slowest part of the sast phase on a large solution)
  --install          install any missing scanners into ~/.local/bin, then exit
  --progress         emit NDJSON progress events to stderr (@@VS-prefixed) for a
                     supervising UI; human log lines are unaffected
  --check            report scanner availability, then exit
  -h, --help         this text
EOF
}

# ---------------------------------------------------------------------------
# argument parsing
# ---------------------------------------------------------------------------
REPO=""
OUT=""
PHASES="deps,sast,secrets,iac,image"
FAIL_ON=""
NO_RESTORE=0
NO_ROSLYN=0
DO_INSTALL=0
DO_CHECK=0
IMAGES=()
DISCOVER=0
PULL=0
SBOM=0
ALL_DOCKERFILES=0
PROGRESS=0
SKIPS=()
[[ -n ${VULN_SCAN_SKIP:-} ]] && IFS=':' read -r -a SKIPS <<<"$VULN_SCAN_SKIP"

while [[ $# -gt 0 ]]; do
	case "$1" in
		--repo) REPO=$2; shift 2 ;;
		--out) OUT=$2; shift 2 ;;
		--phases) PHASES=$2; shift 2 ;;
		--image)
			if [[ $2 == auto ]]; then DISCOVER=1; else IMAGES+=("$2"); fi
			shift 2 ;;
		--pull) PULL=1; shift ;;
		--sbom) SBOM=1; shift ;;
		--all-dockerfiles) ALL_DOCKERFILES=1; shift ;;
		--skip) SKIPS+=("$2"); shift 2 ;;
		--fail-on) FAIL_ON=${2^^}; shift 2 ;;
		--no-restore) NO_RESTORE=1; shift ;;
		--no-roslyn) NO_ROSLYN=1; shift ;;
		--install) DO_INSTALL=1; shift ;;
		--progress) PROGRESS=1; shift ;;
		--check) DO_CHECK=1; shift ;;
		-h|--help) usage; exit 0 ;;
		*) echo "scan.sh: unknown option $1" >&2; usage >&2; exit 2 ;;
	esac
done

# ---------------------------------------------------------------------------
# scanner inventory
# ---------------------------------------------------------------------------

have() { command -v "$1" >/dev/null 2>&1; }

tool_version() {
	case "$1" in
		trivy) trivy --version 2>/dev/null | awk 'NR==1{print $2}' ;;
		grype) grype version 2>/dev/null | awk '/^Version:/{print $2}' ;;
		osv-scanner) osv-scanner --version 2>/dev/null | awk 'NR==1{print $NF}' ;;
		semgrep) semgrep --version 2>/dev/null | tail -1 ;;
		gitleaks) gitleaks version 2>/dev/null | awk '{print $NF}' ;;
		hadolint) hadolint --version 2>/dev/null | awk '{print $NF}' ;;
		jq) jq --version 2>/dev/null ;;
		dotnet) dotnet --version 2>/dev/null ;;
		npm) npm --version 2>/dev/null ;;
		pip-audit) pip-audit --version 2>/dev/null | awk '{print $NF}' ;;
		govulncheck) echo "present" ;;
		cargo-audit) cargo audit --version 2>/dev/null | awk '{print $NF}' ;;
		*) echo "?" ;;
	esac
}

# Ecosystem-native auditors. They beat generic lockfile diffing (govulncheck does
# symbol-level reachability; npm/dotnet/pip-audit resolve the real dependency graph),
# so they run in addition to trivy/osv rather than instead of them.
NATIVE_TOOLS=(npm dotnet pip-audit govulncheck cargo-audit)
CORE_TOOLS=(jq trivy grype osv-scanner semgrep gitleaks hadolint)

install_missing() {
	mkdir -p "$HOME/.local/bin"
	local tmp
	tmp=$(mktemp -d)
	# jq first: the release-tag lookups below need it, and some hosts ship jq only
	# as a shell builtin/alias, which a script never inherits.
	if ! have jq; then
		curl -sSfL -o "$tmp/jq" https://github.com/jqlang/jq/releases/latest/download/jq-linux-amd64 &&
			install -m755 "$tmp/jq" "$HOME/.local/bin/jq"
		export PATH="$HOME/.local/bin:$PATH"
	fi
	if ! have trivy; then
		local tag ver
		tag=$(curl -sS https://api.github.com/repos/aquasecurity/trivy/releases/latest | jq -r .tag_name)
		ver=${tag#v}
		curl -sSfL -o "$tmp/trivy.tgz" "https://github.com/aquasecurity/trivy/releases/download/${tag}/trivy_${ver}_Linux-64bit.tar.gz" &&
			tar -C "$tmp" -xzf "$tmp/trivy.tgz" trivy && install -m755 "$tmp/trivy" "$HOME/.local/bin/trivy"
	fi
	if ! have grype; then
		curl -sSfL https://raw.githubusercontent.com/anchore/grype/main/install.sh | sh -s -- -b "$HOME/.local/bin" >/dev/null
	fi
	if ! have osv-scanner; then
		curl -sSfL -o "$tmp/osv" https://github.com/google/osv-scanner/releases/latest/download/osv-scanner_linux_amd64 &&
			install -m755 "$tmp/osv" "$HOME/.local/bin/osv-scanner"
	fi
	if ! have hadolint; then
		curl -sSfL -o "$tmp/hadolint" https://github.com/hadolint/hadolint/releases/latest/download/hadolint-Linux-x86_64 &&
			install -m755 "$tmp/hadolint" "$HOME/.local/bin/hadolint"
	fi
	if ! have gitleaks; then
		local gtag gver
		gtag=$(curl -sS https://api.github.com/repos/gitleaks/gitleaks/releases/latest | jq -r .tag_name)
		gver=${gtag#v}
		curl -sSfL -o "$tmp/gl.tgz" "https://github.com/gitleaks/gitleaks/releases/download/${gtag}/gitleaks_${gver}_linux_x64.tar.gz" &&
			tar -C "$tmp" -xzf "$tmp/gl.tgz" gitleaks && install -m755 "$tmp/gitleaks" "$HOME/.local/bin/gitleaks"
	fi
	# Python-based scanners go through uv exclusively — no distro python, no pip,
	# no venv juggling. --python pins a uv-managed CPython, which matters because
	# pip-audit builds a throwaway venv to resolve transitive deps and therefore
	# needs an interpreter with ensurepip (distro pythons often split that out).
	if ! have semgrep || ! have pip-audit; then
		have uv || curl -sSfL https://astral.sh/uv/install.sh | sh >/dev/null
		export PATH="$HOME/.local/bin:$PATH"
		have semgrep || uv tool install --python 3.13 semgrep >/dev/null
		have pip-audit || uv tool install --python 3.13 pip-audit >/dev/null
	fi
	# Toolchain-bound auditors: installable only where their language is installed.
	have go && ! have govulncheck && go install golang.org/x/vuln/cmd/govulncheck@latest >/dev/null 2>&1
	have cargo && ! cargo audit --version >/dev/null 2>&1 && cargo install cargo-audit >/dev/null 2>&1
	rm -rf "$tmp"
	report_tools
}

report_tools() {
	local t
	for t in "${CORE_TOOLS[@]}" "${NATIVE_TOOLS[@]}"; do
		if have "$t" || { [[ $t == cargo-audit ]] && cargo audit --version >/dev/null 2>&1; }; then
			printf '  %-12s %s\n' "$t" "$(tool_version "$t")"
			continue
		fi
		printf '  %-12s MISSING\n' "$t"
	done
}

[[ $DO_INSTALL == 1 ]] && { install_missing; exit 0; }
[[ $DO_CHECK == 1 ]] && { report_tools; exit 0; }

# jq does the entire normalization layer; without a real binary the report is
# silently half-empty. Some hosts expose jq only as a shell builtin/alias.
have jq || { echo "scan.sh: jq not found on PATH — run: scan.sh --install" >&2; exit 2; }

# ---------------------------------------------------------------------------
# workspace setup
# ---------------------------------------------------------------------------

# A git checkout is the normal case, but an unpacked release/vendor tree must also
# be scannable, so git is a source of file lists and history — not a requirement.
TARGET=$(cd -- "${REPO:-$PWD}" 2>/dev/null && pwd)
[[ -z $TARGET ]] && { echo "scan.sh: --repo path does not exist" >&2; exit 2; }
REPO=$(git -C "$TARGET" rev-parse --show-toplevel 2>/dev/null)
IS_GIT=1
if [[ -z $REPO ]]; then
	IS_GIT=0
	REPO=$TARGET
fi
REPO_NAME=$(basename "$REPO")
COMMIT=$([[ $IS_GIT == 1 ]] && git -C "$REPO" rev-parse --short HEAD 2>/dev/null || echo "no-git")
BRANCH=$([[ $IS_GIT == 1 ]] && git -C "$REPO" branch --show-current 2>/dev/null || echo "-")
STAMP=$(date +%Y%m%d-%H%M%S)
OUT=${OUT:-$HOME/.local/state/vuln-scan/$REPO_NAME/$STAMP}
RAW=$OUT/raw
NORM=$OUT/norm
mkdir -p "$RAW" "$NORM"
ln -sfn "$OUT" "$(dirname "$OUT")/latest" 2>/dev/null

want_phase() { [[ ",$PHASES," == *",$1,"* ]]; }
[[ ${#IMAGES[@]} -gt 0 ]] && ! want_phase image && PHASES="$PHASES,image"

# Skip arguments in the form each scanner expects.
TRIVY_SKIP=()
for s in "${SKIPS[@]}"; do
	[[ -z $s ]] && continue
	TRIVY_SKIP+=(--skip-dirs "$s")
done
skipped() {
	local p=$1 s
	for s in "${SKIPS[@]}"; do
		[[ -n $s && $p == "$s"* ]] && return 0
	done
	return 1
}

# ---------------------------------------------------------------------------
# ecosystem + language detection
#
# Drives which native auditors run and which semgrep language packs load, so the
# same script is useful on a Go, Python, or Rust repo without per-repo config.
# ---------------------------------------------------------------------------

TRACKED=$NORM/tracked.txt
if [[ $IS_GIT == 1 ]]; then
	git -C "$REPO" ls-files >"$TRACKED"
else
	( cd "$REPO" && find . \( -name .git -o -name node_modules -o -name dist -o -name obj \
		-o -name target -o -name .venv -o -name venv -o -name __pycache__ \) -prune -o -type f -print ) |
		sed 's|^\./||' >"$TRACKED"
fi

tracked_any() { grep -qiE "$1" "$TRACKED"; }

ECOSYSTEMS=()
tracked_any '(^|/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$' && ECOSYSTEMS+=(npm)
tracked_any '\.(sln|slnx|csproj|fsproj|vbproj)$' && ECOSYSTEMS+=(nuget)
tracked_any '(^|/)go\.mod$' && ECOSYSTEMS+=(go)
tracked_any '(^|/)(requirements[^/]*\.txt|pyproject\.toml|poetry\.lock|uv\.lock|Pipfile\.lock|setup\.py)$' && ECOSYSTEMS+=(python)
tracked_any '(^|/)Cargo\.(toml|lock)$' && ECOSYSTEMS+=(rust)
tracked_any '(^|/)(pom\.xml|build\.gradle(\.kts)?)$' && ECOSYSTEMS+=(java)
tracked_any '(^|/)(Gemfile\.lock|\.gemspec)$' && ECOSYSTEMS+=(ruby)
tracked_any '(^|/)composer\.(json|lock)$' && ECOSYSTEMS+=(php)

has_eco() {
	local e
	for e in "${ECOSYSTEMS[@]}"; do
		[[ $e == "$1" ]] && return 0
	done
	return 1
}

# Dockerfiles in scope. The repo-root Dockerfile builds the shipped artifact;
# nested ones (docker/<service>/dockerfile) are almost always dev-environment
# infrastructure, so they are out of scope unless --all-dockerfiles is passed.
dockerfiles() {
	if [[ $ALL_DOCKERFILES == 1 ]]; then
		grep -iE '(^|/)[^/]*dockerfile[^/]*$' "$TRACKED" | while read -r f; do
			skipped "$f" || printf '%s\n' "$f"
		done
		return
	fi
	grep -iE '^[^/]*dockerfile[^/]*$' "$TRACKED"
}

# Nested Dockerfiles are out of scope for the lint, so they must be out of scope
# for semgrep and trivy config too — otherwise the same dev-env file is excluded
# from one tool and reported by another. TRIVY_SKIP is already built by now, so
# these are enforced by the normalized-findings filter rather than a scanner flag.
if [[ $ALL_DOCKERFILES == 0 ]]; then
	while read -r nested; do
		[[ -n $nested ]] && SKIPS+=("$nested")
	done < <(grep -iE '(^|/)[^/]*dockerfile[^/]*$' "$TRACKED" | grep '/')
fi

# Semgrep registry packs: cross-language security packs always, plus one pack per
# language actually present. Loading every language pack would triple scan time.
SEMGREP_PACKS=(p/owasp-top-ten p/security-audit p/secrets p/xss p/sql-injection p/command-injection p/jwt)
tracked_any '\.(cs|csx)$' && SEMGREP_PACKS+=(p/csharp)
tracked_any '\.(ts|tsx|mts|cts)$' && SEMGREP_PACKS+=(p/typescript)
tracked_any '\.(js|jsx|mjs|cjs)$' && SEMGREP_PACKS+=(p/javascript)
tracked_any '\.py$' && SEMGREP_PACKS+=(p/python)
tracked_any '\.go$' && SEMGREP_PACKS+=(p/golang)
tracked_any '\.(java)$' && SEMGREP_PACKS+=(p/java)
tracked_any '\.rs$' && SEMGREP_PACKS+=(p/rust)
tracked_any '\.rb$' && SEMGREP_PACKS+=(p/ruby)
tracked_any '\.php$' && SEMGREP_PACKS+=(p/php)
tracked_any '\.tf$' && SEMGREP_PACKS+=(p/terraform)
tracked_any '(^|/)[^/]*dockerfile[^/]*$' && SEMGREP_PACKS+=(p/dockerfile)

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*" >&2; }

# Scanners run as parallel background jobs, so a bare SIGTERM to this script would
# orphan trivy/semgrep/grype and leave them burning CPU. Kill the jobs explicitly.
# `jobs -p` is used rather than a process-group kill because this script is not
# guaranteed to be its own group leader, and signalling the caller's group would
# take omp down with it.
on_term() {
	trap - TERM INT
	local running
	running=$(jobs -p)
	[[ -n $running ]] && kill $running 2>/dev/null
	exit 130
}
trap on_term TERM INT

# Progress events for a supervising UI. One printf per event so concurrent tool
# jobs cannot interleave a partial line, and a sentinel prefix so a consumer never
# has to parse the human log format.
ev() {
	[[ $PROGRESS == 1 ]] || return 0
	printf '@@VS %s\n' "$(jq -nc "$@")" >&2
}

# Uniform start/done events around every scanner, and normalization moved INTO the
# job: each tool publishes its own findings the moment it finishes, so a UI can
# fill in progressively instead of waiting for the slowest scanner. It also means
# normalization now runs in parallel rather than as a serial tail.
run_tool() {
	local name=$1 fn=$2 nfn=$3 t0=$SECONDS slug count
	slug=$(printf '%s' "$name" | tr -c 'a-zA-Z0-9._-' '_')
	EMIT_FILE="$NORM/parts/$slug.jsonl"
	: >"$EMIT_FILE"
	ev --arg ev start --arg tool "$name" '{ev: $ev, tool: $tool}'
	"$fn"
	[[ $nfn != - ]] && "$nfn"
	count=$(wc -l <"$EMIT_FILE" 2>/dev/null || echo 0)
	ev --arg ev done --arg tool "$name" --arg file "$EMIT_FILE" \
		--argjson s "$((SECONDS - t0))" --argjson n "${count:-0}" \
		'{ev: $ev, tool: $tool, seconds: $s, count: $n, file: $file}'
}

# ---------------------------------------------------------------------------
# shared jq helpers
# ---------------------------------------------------------------------------

cat >"$NORM/lib.jq" <<'JQLIB'
def norm_sev:
	(. // "" | ascii_upcase) as $s
	| if $s | test("CRIT") then "CRITICAL"
	  elif $s | test("^HIGH|^ERROR") then "HIGH"
	  elif $s | test("^MOD|^MEDIUM|^WARN") then "MEDIUM"
	  elif $s | test("^LOW|^STYLE") then "LOW"
	  else "INFO" end;

def cvss_sev:
	(. // "0" | tonumber? // 0) as $n
	| if $n >= 9 then "CRITICAL"
	  elif $n >= 7 then "HIGH"
	  elif $n >= 4 then "MEDIUM"
	  elif $n > 0 then "LOW"
	  else "INFO" end;

# Scanners disagree on ecosystem labels ("pypi"/"PyPI", "golang"/"Go",
# "cargo"/"crates.io"). Without one spelling, the same package is reported twice
# and each row carries only half the data.
def canon_eco:
	(. // "?" | ascii_downcase) as $e
	| if $e | test("^(npm|node)") then "npm"
	  elif $e | test("^(nuget|dotnet)") then "NuGet"
	  elif $e | test("^(pypi|python|pip)") then "PyPI"
	  elif $e | test("^(go|golang|gomod)$") then "Go"
	  elif $e | test("^(crates|cargo|rust)") then "crates.io"
	  elif $e | test("^(maven|java|gradle)") then "Maven"
	  elif $e | test("^(rubygems|gem|ruby)") then "RubyGems"
	  elif $e | test("^(packagist|composer|php)") then "Packagist"
	  # trivy says "os", grype says "deb"/"rpm"/"apk" for the same package
	  elif $e | test("^(os|deb|rpm|apk|dpkg|alpine|ubuntu|debian)") then "os"
	  else (. // "?") end;

def canon_ver: (. // "" | sub("^[vV]"; ""));
# Numeric segment vector, so "10.0.10" sorts above "9.0.18" instead of below it.
def vkey: (. // "0" | canon_ver | [splits("[.+_~-]")] | map(tonumber? // 0));

# Grouping key for a version: osv-scanner PEP440-normalizes to "5.1.0" where
# pip-audit and trivy report "5.1", which would otherwise split one package
# into two rows carrying half the advisories each.
def vgroup: (. // "?" | canon_ver | sub("(\\.0)+$"; ""));

# Trivy lists fixes for every supported major ("10.0.10, 9.0.18, 8.0.29").
# Pick the fix on the installed version's major line; anything else is a downgrade.
def pick_fix($installed; $raw):
	($installed // "" | split(".") | .[0]) as $maj
	| ($raw // "" | split(",") | map(sub("^\\s+";"") | sub("\\s+$";"")) | map(select(length > 0))) as $f
	| if ($f | length) == 0 then null
	  else (($f | map(select(startswith($maj + ".")))) as $same
	        | if ($same | length) > 0 then $same[0] else $f[0] end)
	  end;

def finding($tool; $phase; $sev; $id; $title):
	{ tool: $tool, phase: $phase, severity: ($sev | norm_sev), id: $id, title: $title };
JQLIB

jqn() { jq -L "$NORM" --raw-output "$@"; }

# Each tool job normalizes into its OWN part file. Two reasons: concurrent appends
# to one shared file can interleave a partial line, and a per-tool file lets a
# supervising UI show that tool's findings the moment it finishes instead of
# waiting for every scanner. run_tool sets EMIT_FILE per job (a subshell, so the
# assignment is naturally job-local).
emit() { cat >>"${EMIT_FILE:-$NORM/findings.jsonl}"; }
mkdir -p "$NORM/parts"
: >"$NORM/findings.jsonl"

# ---------------------------------------------------------------------------
# phase: deps
# ---------------------------------------------------------------------------

npm_roots() {
	grep -E '(^|/)package\.json$' "$TRACKED" |
		grep -v node_modules |
		while read -r f; do
			local d=${f%/package.json}
			[[ $f == package.json ]] && d="."
			skipped "$d" || printf '%s\n' "$d"
		done
}

scan_npm() {
	have npm || { log "npm missing — skipping npm audit"; return; }
	local root slug
	while read -r root; do
		[[ -z $root ]] && continue
		[[ -f $REPO/$root/package-lock.json ]] || { log "npm: $root has no lockfile — skipped"; continue; }
		slug=${root//\//_}
		( cd "$REPO/$root" && npm audit --json >"$RAW/npm-$slug.json" 2>"$RAW/npm-$slug.err"
		  npm audit --json --omit=dev >"$RAW/npm-$slug-prod.json" 2>/dev/null ) 
		log "npm audit: $root"
	done < <(npm_roots)
}

norm_npm() {
	local f slug root prod lock
	for f in "$RAW"/npm-*.json; do
		[[ -e $f && $f != *-prod.json ]] || continue
		slug=$(basename "$f" .json); slug=${slug#npm-}
		root=${slug//_//}
		prod="$RAW/npm-$slug-prod.json"
		[[ -f $prod ]] || prod=$f
		lock="$REPO/$root/package-lock.json"
		[[ -f $lock ]] || lock=$f
		# npm audit reports a vulnerable RANGE, not the installed version. The
		# installed version has to come from the lockfile, keyed by the node paths
		# npm audit hands back, or every npm row splits from its trivy/osv twin.
		jqn --arg root "$root" --slurpfile prod "$prod" --slurpfile lock "$lock" 'include "lib";
			($prod[0].vulnerabilities // {} | keys) as $prodpkgs
			| ($lock[0].packages // {}) as $locked
			| (.vulnerabilities // {}) | to_entries[]
			| .key as $name | .value as $v
			| ([$v.nodes[]? | $locked[.].version // empty] | first) as $installed
			# The npm "source" field is an internal numeric id that means nothing to a
			# reader; the advisory URL carries the GHSA, which cross-references osv/trivy.
			| ([$v.via[]? | select(type == "object") | .url // "" | sub(".*/"; "") | select(startswith("GHSA"))] | first) as $ghsa
			| finding("npm-audit"; "deps"; $v.severity;
			          ($ghsa // ($v.via | map(if type == "object" then .source | tostring else empty end) | first) // $name);
			          ($v.via | map(if type == "object" then .title else empty end) | first // "vulnerable package"))
			  + { ecosystem: "npm", package: $name, version: ($installed // $v.range // "?"),
			      range: $v.range,
			      fixed: (if ($v.fixAvailable | type) == "object" then $v.fixAvailable.version else null end),
			      fix_via: (if ($v.fixAvailable | type) == "object" then $v.fixAvailable.name else null end),
			      major_bump: (if ($v.fixAvailable | type) == "object" then $v.fixAvailable.isSemVerMajor else false end),
			      direct: $v.isDirect, scope: (if ($prodpkgs | index($name)) then "prod" else "dev" end),
			      via: ($v.nodes | join(", ")), file: ($root + "/package-lock.json") }' \
			"$f" 2>/dev/null | jq -c . | emit
	done
}

dotnet_solutions() {
	local s
	s=$(grep -E '\.slnx?$' "$TRACKED" | head -5)
	[[ -n $s ]] && { printf '%s\n' "$s"; return; }
	grep -E '\.csproj$' "$TRACKED"
}

scan_dotnet() {
	have dotnet || { log "dotnet missing — skipping NuGet audit"; return; }
	local sln slug
	while read -r sln; do
		[[ -z $sln ]] && continue
		skipped "$sln" && continue
		slug=$(basename "$sln" | tr './' '__')
		if ! dotnet list "$REPO/$sln" package --vulnerable --include-transitive --format json \
			>"$RAW/nuget-$slug.json" 2>"$RAW/nuget-$slug.err"; then
			[[ $NO_RESTORE == 1 ]] && { log "NuGet: $sln needs restore — skipped"; continue; }
			log "NuGet: restoring $sln"
			dotnet restore "$REPO/$sln" >"$RAW/nuget-$slug-restore.log" 2>&1
			dotnet list "$REPO/$sln" package --vulnerable --include-transitive --format json \
				>"$RAW/nuget-$slug.json" 2>>"$RAW/nuget-$slug.err"
		fi
		log "NuGet audit: $sln"
	done < <(dotnet_solutions)
}

norm_nuget() {
	local f
	for f in "$RAW"/nuget-*.json; do
		[[ -e $f ]] || continue
		jqn 'include "lib";
			.projects[]? | (.path // "") as $proj
			| (.frameworks // [])[]
			| ((.topLevelPackages // []) | map(. + { top: true })) + ((.transitivePackages // []) | map(. + { top: false }))
			| .[]
			| . as $p | (.vulnerabilities // [])[]
			| finding("dotnet-list"; "deps"; .severity; (.advisoryurl | sub(".*/";"")); "advisory " + (.advisoryurl | sub(".*/";"")))
			  + { ecosystem: "NuGet", package: $p.id, version: $p.resolvedVersion, fixed: null,
			      direct: $p.top, scope: (if ($proj | test("[/\\\\](test|tests)[/\\\\]")) then "dev" else "prod" end),
			      file: ($proj | sub(".*/";"")), url: .advisoryurl }' \
			"$f" 2>/dev/null | jq -c . | emit
	done
}

scan_trivy_fs() {
	have trivy || { log "trivy missing — skipping fs scan"; return; }
	# misconfig is deliberately absent: `trivy config` covers the same rules in the
	# iac phase, and running both reports every misconfiguration twice.
	trivy fs --scanners vuln,secret --format json --output "$RAW/trivy-fs.json" \
		--skip-dirs '**/node_modules' "${TRIVY_SKIP[@]}" --cache-dir "$HOME/.cache/trivy" \
		"$REPO" >"$RAW/trivy-fs.log" 2>&1
	log "trivy fs: done"
}

norm_trivy_fs() {
	[[ -s $RAW/trivy-fs.json ]] || return
	# Dependency CVEs. Trivy reads *.deps.json / lockfiles, so it supplies the fix
	# versions `dotnet list --vulnerable` withholds. Dedupe: one deps.json per project
	# repeats the same package.
	jqn --arg repo "$REPO/" 'include "lib";
		[ .Results[]? | select(.Vulnerabilities) | .Target as $t | .Class as $c | .Vulnerabilities[]
		  | finding("trivy-fs"; "deps"; .Severity; .VulnerabilityID; (.Title // .PkgName + " advisory"))
		    + { ecosystem: (if $c == "lang-pkgs" then (.PkgIdentifier.PURL // "" | sub("^pkg:";"") | sub("/.*";"")) else "os" end),
		        package: .PkgName, version: .InstalledVersion,
		        fixed: pick_fix(.InstalledVersion; .FixedVersion),
		        scope: (if ($t | test("[/\\\\](test|tests)[/\\\\]")) then "dev" else null end),
		        file: ($t | sub($repo; "")), url: .PrimaryURL } ]
		| group_by([.package, .version, .id]) | map(.[0] + { occurrences: length })
		| .[]' "$RAW/trivy-fs.json" 2>/dev/null | jq -c . | emit

	jqn --arg repo "$REPO/" 'include "lib";
		.Results[]? | select(.Secrets) | .Target as $t | .Secrets[]
		| finding("trivy-fs"; "secrets"; .Severity; .RuleID; .Title)
		  + { file: ($t | sub($repo; "")), line: .StartLine, match: (.Match // "" | .[0:80]) }' \
		"$RAW/trivy-fs.json" 2>/dev/null | jq -c . | emit

}

scan_osv() {
	have osv-scanner || { log "osv-scanner missing — skipping"; return; }
	osv-scanner scan source -r "$REPO" --format json --output "$RAW/osv.json" >"$RAW/osv.log" 2>&1
	log "osv-scanner: done"
}

norm_osv() {
	[[ -s $RAW/osv.json ]] || return
	# OSV carries the fix in affected[].ranges[].events[].fixed. The applicable fix
	# is the SMALLEST fixed version above the installed one — anything lower belongs
	# to an older release line and would be a downgrade.
	jqn --arg repo "$REPO/" 'include "lib";
		.results[]? | (.source.path | sub($repo; "")) as $src | .packages[]?
		| .package as $pkg | (.groups // []) as $groups | .vulnerabilities[]?
		| .id as $id | ($pkg.version | vkey) as $iv
		| ($groups | map(select(.ids | index($id))) | first) as $g
		| ([ .affected[]? | select(.package.name == $pkg.name)
		     | .ranges[]?.events[]?.fixed // empty ]
		   | map(select(vkey > $iv)) | if length == 0 then null else (min_by(vkey)) end) as $fix
		| finding("osv-scanner"; "deps"; ($g.max_severity | cvss_sev); $id; (.summary // "OSV advisory"))
		  + { ecosystem: $pkg.ecosystem, package: $pkg.name, version: $pkg.version,
		      fixed: $fix, file: $src, cvss: ($g.max_severity // null) }' \
		"$RAW/osv.json" 2>/dev/null | jq -c . | emit
}

# Go: govulncheck is the only scanner that reports whether a vulnerable symbol is
# actually reachable from your code, which kills most go.sum false positives.
scan_go() {
	have govulncheck || { log "govulncheck missing (needs a Go toolchain) — go.mod still covered by trivy/osv"; return; }
	local mod dir slug
	while read -r mod; do
		[[ -z $mod ]] && continue
		skipped "$mod" && continue
		dir=${mod%/go.mod}
		[[ $mod == go.mod ]] && dir="."
		slug=$(printf '%s' "$dir" | tr '/.' '__')
		( cd "$REPO/$dir" && govulncheck -format sarif ./... ) >"$RAW/govulncheck-$slug.json" 2>"$RAW/govulncheck-$slug.err"
		log "govulncheck: $dir"
	done < <(grep -E '(^|/)go\.mod$' "$TRACKED")
}

norm_go() {
	local f
	for f in "$RAW"/govulncheck-*.json; do
		[[ -s $f ]] || continue
		jqn 'include "lib";
			(.runs[0].tool.driver.rules // []) as $rules
			| .runs[0].results[]?
			| .ruleId as $rid
			| ($rules | map(select(.id == $rid)) | first) as $rule
			| finding("govulncheck"; "deps"; (.level // "warning"); $rid;
			          ($rule.shortDescription.text // .message.text // "Go advisory" | gsub("\\s+"; " ") | .[0:200]))
			  + { ecosystem: "Go", package: ($rule.properties.tags // [] | first // "-"),
			      version: null, fixed: null, scope: "prod",
			      file: (.locations[0].physicalLocation.artifactLocation.uri // "go.mod"),
			      line: (.locations[0].physicalLocation.region.startLine // 0),
			      reachable: true }' "$f" 2>/dev/null | jq -c . | emit
	done
}

# Python: pip-audit is the PyPA-maintained auditor; it resolves requirement files
# and pyproject projects rather than pattern-matching a lockfile.
scan_python() {
	have pip-audit || { log "pip-audit missing — python deps still covered by trivy/osv"; return; }
	local req slug lock dir
	while read -r req; do
		[[ -z $req ]] && continue
		skipped "$req" && continue
		slug=$(printf '%s' "$req" | tr '/.' '__')
		# Full resolution needs a working venv (ensurepip); where that is absent,
		# --no-deps audits the pinned lines, which is what a lockfile-style
		# requirements.txt contains anyway.
		pip-audit --format json --progress-spinner=off --desc on --aliases on -r "$REPO/$req" \
			>"$RAW/pipaudit-$slug.json" 2>"$RAW/pipaudit-$slug.err" ||
			pip-audit --format json --progress-spinner=off --desc on --aliases on --no-deps \
				-r "$REPO/$req" >"$RAW/pipaudit-$slug.json" 2>>"$RAW/pipaudit-$slug.err"
		log "pip-audit: $req"
	done < <(grep -E '(^|/)requirements[^/]*\.txt$' "$TRACKED")

	# uv-managed projects: audit the resolved lock, not the loose pyproject ranges.
	have uv || return
	while read -r lock; do
		[[ -z $lock ]] && continue
		skipped "$lock" && continue
		dir=${lock%/uv.lock}
		[[ $lock == uv.lock ]] && dir="."
		slug=$(printf '%s' "$dir" | tr '/.' '__')
		( cd "$REPO/$dir" && uv export --frozen --no-hashes --no-emit-project \
			--format requirements.txt -o "$RAW/uvexport-$slug.txt" ) >/dev/null 2>&1 || continue
		pip-audit --format json --progress-spinner=off --desc on --aliases on --no-deps \
			-r "$RAW/uvexport-$slug.txt" >"$RAW/pipaudit-uv-$slug.json" 2>"$RAW/pipaudit-uv-$slug.err"
		log "pip-audit (uv lock): $dir"
	done < <(grep -E '(^|/)uv\.lock$' "$TRACKED")
}

norm_python() {
	local f
	for f in "$RAW"/pipaudit-*.json; do
		[[ -s $f ]] || continue
		jqn 'include "lib";
			.dependencies[]? | .name as $n | .version as $v | .vulns[]?
			| finding("pip-audit"; "deps"; "HIGH"; .id; (.description // "PyPI advisory" | gsub("\\s+"; " ") | .[0:200]))
			  + { ecosystem: "PyPI", package: $n, version: $v,
			      fixed: (.fix_versions // [] | last), scope: "prod",
			      aliases: (.aliases // [] | join(", ")) }' "$f" 2>/dev/null | jq -c . | emit
	done
}

scan_rust() {
	cargo audit --version >/dev/null 2>&1 || { log "cargo-audit missing — Cargo.lock still covered by trivy/osv"; return; }
	local lock dir slug
	while read -r lock; do
		[[ -z $lock ]] && continue
		skipped "$lock" && continue
		dir=${lock%/Cargo.lock}
		[[ $lock == Cargo.lock ]] && dir="."
		slug=$(printf '%s' "$dir" | tr '/.' '__')
		( cd "$REPO/$dir" && cargo audit --json ) >"$RAW/cargoaudit-$slug.json" 2>"$RAW/cargoaudit-$slug.err"
		log "cargo audit: $dir"
	done < <(grep -E '(^|/)Cargo\.lock$' "$TRACKED")
}

norm_rust() {
	local f
	for f in "$RAW"/cargoaudit-*.json; do
		[[ -s $f ]] || continue
		jqn 'include "lib";
			.vulnerabilities.list[]?
			| finding("cargo-audit"; "deps"; (.advisory.cvss // "HIGH"); .advisory.id; .advisory.title)
			  + { ecosystem: "crates.io", package: .package.name, version: .package.version,
			      fixed: (.versions.patched // [] | first), scope: "prod", url: .advisory.url }' \
			"$f" 2>/dev/null | jq -c . | emit
	done
}

# ---------------------------------------------------------------------------
# phase: sast
# ---------------------------------------------------------------------------

# Roslyn security analyzers ship inside the .NET SDK, so this is real compiler-grade
# analysis with nothing to install. It complements semgrep rather than duplicating
# it: semgrep matches syntax in one file, these run during compilation with full
# symbol and (for CA3xxx) dataflow information.
scan_roslyn() {
	have dotnet || { log "dotnet missing — skipping Roslyn analyzers"; return; }
	local sln slug build_root
	while read -r sln; do
		[[ -z $sln ]] && continue
		skipped "$sln" && continue
		slug=$(basename "$sln" | tr './' '__')
		# Analyzers only run when the compiler runs, so a full rebuild is required.
		# Output goes to a throwaway root: an in-repo build would invalidate the
		# developer's incremental state, and the artifacts are hundreds of megabytes.
		build_root=$(mktemp -d)
		dotnet build "$REPO/$sln" -t:Rebuild --nologo -v q \
			-p:CustomBeforeMicrosoftCommonProps="$SELF_DIR/roslyn.props" \
			-p:VulnScanBuildRoot="$build_root/" \
			>"$RAW/roslyn-$slug.log" 2>&1
		rm -rf "$build_root"
		log "roslyn analyzers: $sln"
	done < <(dotnet_solutions)
}

norm_roslyn() {
	local f
	for f in "$RAW"/roslyn-*.log; do
		[[ -s $f ]] || continue
		# CA3xxx are the taint rules: a reported one means the analyzer traced a path
		# from an untrusted source to a sink. Everything else here is review-class
		# (CA2100 "review if this query accepts user input") or weak-primitive advice,
		# so it does not get the same weight.
		grep -ohE '^[^ ]+\([0-9]+,[0-9]+\): warning (CA|SCS)[0-9]+: [^[]*' "$f" |
			jqn -R 'include "lib";
				capture("^(?<file>[^(]+)\\((?<line>[0-9]+),[0-9]+\\): warning (?<id>(CA|SCS)[0-9]+): (?<msg>.*)$")
				| finding("roslyn"; "sast"; (if .id | test("^CA3") then "HIGH" else "MEDIUM" end); .id;
				          (.msg | sub("\\s+\\(https://[^)]*\\)\\s*$"; "") | sub("\\s+$"; "")))
				  + { file: .file, line: (.line | tonumber) }' 2>/dev/null |
			jq -c --arg repo "$REPO/" '.file |= sub($repo; "")' |
			jq -s 'unique_by([.file, .line, .id]) | .[]' | jq -c . | emit
	done
}

scan_semgrep() {
	have semgrep || { log "semgrep missing — skipping SAST"; return; }
	local args=()
	local p
	for p in "${SEMGREP_PACKS[@]}"; do args+=(--config "$p"); done
	# Local rules cover blind spots the registry packs have by construction — e.g.
	# nothing in them parses Angular templates.
	[[ -d $SELF_DIR/rules ]] && args+=(--config "$SELF_DIR/rules")
	for p in "${SKIPS[@]}"; do [[ -n $p ]] && args+=(--exclude "$p"); done
	( cd "$REPO" && semgrep scan "${args[@]}" --metrics=off --json --output "$RAW/semgrep.json" \
		--exclude node_modules --exclude dist --exclude '*.min.js' . ) >"$RAW/semgrep.log" 2>&1
	log "semgrep: $(grep -oE 'Ran [0-9]+ rules on [0-9]+ files: [0-9]+ findings' "$RAW/semgrep.log" | tail -1)"
}

norm_semgrep() {
	[[ -s $RAW/semgrep.json ]] || return
	jqn 'include "lib";
		.results[]?
		| finding("semgrep"; "sast"; .extra.severity;
		          # semgrep derives ids for file-based rules from the config path
		          # ("home.dev..omp.agent.skills.vuln-scan.rules.angular-…"); keep the id.
		          (.check_id | sub("^.*\\.rules\\."; ""));
		          (.extra.message | gsub("\\s+"; " ") | .[0:200]))
		  + { file: .path, line: .start.line,
		      cwe: (.extra.metadata.cwe // [] | if type == "array" then join("; ") else . end),
		      confidence: .extra.metadata.confidence }' \
		"$RAW/semgrep.json" 2>/dev/null | jq -c . | emit
}

# ---------------------------------------------------------------------------
# phase: secrets
# ---------------------------------------------------------------------------

scan_gitleaks() {
	have gitleaks || { log "gitleaks missing — skipping secret scan"; return; }
	# History scanning is the finding that matters: a committed secret is leaked
	# forever, whereas a worktree hit may just be a local dev artifact.
	[[ $IS_GIT == 1 ]] && gitleaks git "$REPO" --report-path "$RAW/gitleaks-history.json" \
		--report-format json --no-banner >"$RAW/gitleaks-history.log" 2>&1
	gitleaks dir "$REPO" --report-path "$RAW/gitleaks-worktree.json" --report-format json \
		--no-banner >"$RAW/gitleaks-worktree.log" 2>&1
	log "gitleaks: history + worktree done"
}

norm_gitleaks() {
	local f src
	for f in history worktree; do
		[[ -s $RAW/gitleaks-$f.json ]] || continue
		src=$f
		jqn --arg repo "$REPO/" --arg src "$src" 'include "lib";
			.[]? | finding("gitleaks-" + $src; "secrets"; "HIGH"; .RuleID; .Description // .RuleID)
			+ { file: (.File | sub($repo; "")), line: .StartLine,
			    match: (.Match // "" | gsub("\\s+"; " ") | .[0:80]),
			    commit: (.Commit // "" | .[0:8]), date: (.Date // "" | .[0:10]),
			    committed: ($src == "history") }' \
			"$RAW/gitleaks-$f.json" 2>/dev/null | jq -c . | emit
	done
}

# ---------------------------------------------------------------------------
# phase: iac
# ---------------------------------------------------------------------------

scan_trivy_config() {
	have trivy || return
	trivy config --format json --output "$RAW/trivy-config.json" "${TRIVY_SKIP[@]}" \
		--cache-dir "$HOME/.cache/trivy" "$REPO" >"$RAW/trivy-config.log" 2>&1
	log "trivy config: done"
}

norm_trivy_config() {
	[[ -s $RAW/trivy-config.json ]] || return
	jqn --arg repo "$REPO/" 'include "lib";
		.Results[]? | select(.Misconfigurations) | .Target as $t | .Misconfigurations[]
		| finding("trivy-config"; "iac"; .Severity; .ID; .Title)
		  + { file: ($t | sub($repo; "")), line: (.CauseMetadata.StartLine // 0),
		      detail: (.Message // ""), fix: (.Resolution // "") }' \
		"$RAW/trivy-config.json" 2>/dev/null | jq -c . | emit
}

scan_hadolint() {
	have hadolint || { log "hadolint missing — skipping Dockerfile lint"; return; }
	local df slug
	while read -r df; do
		[[ -z $df ]] && continue
		skipped "$df" && continue
		slug=$(printf '%s' "$df" | tr '/.' '__')
		hadolint -f json "$REPO/$df" >"$RAW/hadolint-$slug.json" 2>/dev/null
		jqn --arg df "$df" 'include "lib";
			.[]? | finding("hadolint"; "iac"; .level; .code; .message)
			+ { file: $df, line: .line }' "$RAW/hadolint-$slug.json" 2>/dev/null | jq -c . | emit
	done < <(dockerfiles)
	log "hadolint: $(dockerfiles | tr '\n' ' ')"
}

# ---------------------------------------------------------------------------
# phase: image
# ---------------------------------------------------------------------------


# Images worth scanning, without asking the caller to name them:
#   1. the RUNTIME base of each in-scope Dockerfile — a stale base tag is the most
#      common source of shipped OS/runtime CVEs. That is the last FROM: earlier
#      stages are build tooling (sdk, node) that never reaches production;
#   2. images already built from this project locally.
# Stage aliases and unresolved ARG refs are dropped; `scratch` has nothing to scan.
discover_images() {
	local df ref alias aliases=() refs=() i img
	while read -r df; do
		[[ -z $df ]] && continue
		aliases=()
		refs=()
		while read -r ref alias; do
			[[ -n $alias ]] && aliases+=("$alias")
			refs+=("$ref")
		done < <(awk 'toupper($1) == "FROM" {
				ref = $2; alias = ""
				for (i = 3; i <= NF; i++) if (toupper($i) == "AS") alias = $(i + 1)
				print ref "\t" alias
			}' "$REPO/$df")

		# Walk stages backwards to the last real base image: a final stage may itself
		# be `FROM <earlier-stage>`, which is not an image anyone can scan.
		for ((i = ${#refs[@]} - 1; i >= 0; i--)); do
			img=${refs[i]}
			[[ -z $img || $img == scratch || $img == *'$'* ]] && continue
			printf '%s\n' " ${aliases[*]} " | grep -qF " $img " && continue
			printf '%s\n' "$img"
			break
		done
	done < <(dockerfiles)

	# Compose/CI build this project's own image as <project>-<service>; the service
	# named after the repo is the app image, the rest are dev-env infrastructure.
	have docker || return
	docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null |
		grep -vE ':<none>$' |
		grep -E "^($REPO_NAME|$REPO_NAME[-_]$REPO_NAME):" || true
}

scan_images() {
	have trivy || { log "trivy missing — skipping image scan"; return; }
	local img slug s
	for img in "${IMAGES[@]}"; do
		[[ -z $img ]] && continue
		# --skip applies to image refs by substring, so one `--skip keycloak` covers
		# both the Dockerfile path and the image built from it.
		for s in "${SKIPS[@]}"; do
			[[ -n $s && $img == *"$s"* ]] && { log "image skipped: $img"; continue 2; }
		done
		# A discovered image that is not local yet would mean a surprise registry
		# pull inside a routine scan; --pull opts into that.
		if [[ $PULL == 0 ]] && have docker && ! docker image inspect "$img" >/dev/null 2>&1; then
			log "image not present locally, skipped (use --pull): $img"
			continue
		fi
		slug=$(printf '%s' "$img" | tr '/:@' '___')
		trivy image --scanners vuln --format json --output "$RAW/trivy-image-$slug.json" \
			--cache-dir "$HOME/.cache/trivy" "$img" >"$RAW/trivy-image-$slug.log" 2>&1
		jqn --arg img "$img" 'include "lib";
			.Results[]? | select(.Vulnerabilities) | .Class as $c | .Vulnerabilities[]
			| finding("trivy-image"; "image"; .Severity; .VulnerabilityID; (.Title // .PkgName))
			  + { ecosystem: (if $c == "lang-pkgs" then "dotnet" else "os" end),
			      package: .PkgName, version: .InstalledVersion,
			      fixed: pick_fix(.InstalledVersion; .FixedVersion),
			      scope: "prod", image: $img, url: .PrimaryURL }' \
			"$RAW/trivy-image-$slug.json" 2>/dev/null | jq -c . | emit

		[[ $SBOM == 1 ]] && trivy image --format cyclonedx \
			--output "$OUT/sbom-$slug.cdx.json" --cache-dir "$HOME/.cache/trivy" "$img" \
			>>"$RAW/trivy-image-$slug.log" 2>&1
		log "trivy image: $img"

		have grype || continue
		grype "$img" -o json --file "$RAW/grype-$slug.json" >"$RAW/grype-$slug.log" 2>&1
		jqn --arg img "$img" 'include "lib";
			.matches[]? | .vulnerability as $v
			| finding("grype"; "image"; $v.severity; $v.id; ($v.description // "" | .[0:160]))
			  + { ecosystem: .artifact.type, package: .artifact.name, version: .artifact.version,
			      fixed: ($v.fix.versions // [] | first), scope: "prod", image: $img }' \
			"$RAW/grype-$slug.json" 2>/dev/null | jq -c . | emit
	done
}

# ---------------------------------------------------------------------------
# run phases
# ---------------------------------------------------------------------------

# Asking for the image phase without naming an image means "work out which images
# matter", not "scan nothing".
if want_phase image && { [[ ${#IMAGES[@]} -eq 0 ]] || [[ $DISCOVER == 1 ]]; }; then
	while read -r discovered; do
		[[ -n $discovered ]] && IMAGES+=("$discovered")
	done < <(discover_images | awk '!seen[$0]++')
	log "images discovered: ${IMAGES[*]:-none}"
fi

log "repo=$REPO ($BRANCH @ $COMMIT) ecosystems=${ECOSYSTEMS[*]:-none} out=$OUT phases=$PHASES"

# name:scanner:normalizer — "-" where the scanner normalizes inline. The plan is
# built before anything runs so a UI can show every scanner as queued up front,
# rather than discovering them one at a time as they start.
PLAN=()
if want_phase deps; then
	has_eco npm && PLAN+=("npm audit:scan_npm:norm_npm")
	has_eco nuget && PLAN+=("dotnet list:scan_dotnet:norm_nuget")
	has_eco go && PLAN+=("govulncheck:scan_go:norm_go")
	has_eco python && PLAN+=("pip-audit:scan_python:norm_python")
	has_eco rust && PLAN+=("cargo audit:scan_rust:norm_rust")
	PLAN+=("osv-scanner:scan_osv:norm_osv")
fi
# trivy fs feeds deps + secrets; misconfig belongs to `trivy config` in the iac phase.
( want_phase deps || want_phase secrets ) && PLAN+=("trivy fs:scan_trivy_fs:norm_trivy_fs")
want_phase sast && PLAN+=("semgrep:scan_semgrep:norm_semgrep")
want_phase sast && has_eco nuget && [[ $NO_ROSLYN == 0 ]] && PLAN+=("roslyn:scan_roslyn:norm_roslyn")
want_phase secrets && PLAN+=("gitleaks:scan_gitleaks:norm_gitleaks")
want_phase iac && PLAN+=("trivy config:scan_trivy_config:norm_trivy_config" "hadolint:scan_hadolint:-")
[[ ${#IMAGES[@]} -gt 0 ]] && PLAN+=("trivy image:scan_images:-")

ev --arg ev init --arg repo "$REPO_NAME" --arg branch "$BRANCH" --arg commit "$COMMIT" \
	--arg phases "$PHASES" --arg out "$OUT" \
	--argjson ecosystems "$(printf '%s\n' "${ECOSYSTEMS[@]:-}" | jq -R -s 'split("\n") | map(select(length > 0))')" \
	--argjson images "$(printf '%s\n' "${IMAGES[@]:-}" | jq -R -s 'split("\n") | map(select(length > 0))')" \
	--argjson tools "$(printf '%s\n' "${PLAN[@]:-}" | jq -R -s 'split("\n") | map(select(length > 0) | sub(":.*"; ""))')" \
	'{ev: $ev, repo: $repo, branch: $branch, commit: $commit, phases: ($phases | split(",")),
	  ecosystems: $ecosystems, images: $images, tools: $tools, out: $out}'

pids=()
for entry in "${PLAN[@]}"; do
	IFS=':' read -r plan_name plan_scan plan_norm <<<"$entry"
	run_tool "$plan_name" "$plan_scan" "$plan_norm" &
	pids+=($!)
done
wait "${pids[@]}" 2>/dev/null

ev --arg ev phase --arg name triaging '{ev: $ev, name: $name}'
log "triaging"
cat "$NORM"/parts/*.jsonl >"$NORM/findings.jsonl" 2>/dev/null

# Drop phases the caller did not ask for, plus anything under a --skip prefix:
# gitleaks and semgrep have no equivalent exclusion flag, so the filter has to be
# applied here or the skipped tree comes back through them.
printf '%s\n' "${SKIPS[@]}" | grep -v '^$' | jq -R -s 'split("\n") | map(select(length > 0))' >"$NORM/skips.json"
jq -c --arg phases ",$PHASES," --slurpfile skips "$NORM/skips.json" '
	select(.phase as $p | $phases | contains("," + $p + ","))
	| select((.file // "") as $f | ($skips[0] | map(. as $s | select($f | startswith($s))) | length) == 0)' \
	"$NORM/findings.jsonl" >"$NORM/filtered.jsonl"

# ---------------------------------------------------------------------------
# triage: an uncommitted file cannot leak, so worktree-only secret hits in
# gitignored artifacts (dev certs, cached auth tokens) are recorded as
# local_only instead of dominating the report. History hits stay first-class.
# ---------------------------------------------------------------------------

jq -r 'select(.file != null) | .file' "$NORM/filtered.jsonl" | sort -u >"$NORM/files.txt"
: >"$NORM/ignored.txt"
[[ -s $NORM/files.txt && $IS_GIT == 1 ]] && git -C "$REPO" check-ignore --stdin <"$NORM/files.txt" >"$NORM/ignored.txt" 2>/dev/null
jq -R -s 'split("\n") | map(select(length > 0))' "$NORM/ignored.txt" >"$NORM/ignored.json"

jq -L "$NORM" -s --slurpfile ignored "$NORM/ignored.json" 'include "lib";
	map(. + {
		local_only: (((.committed // true) == false or .phase == "secrets")
		             and ((.file // "") as $f | ($ignored[0] | index($f)) != null)),
		ecosystem: (if .ecosystem then (.ecosystem | canon_eco) else null end),
		version: (if .version then (.version | canon_ver) else null end),
		fixed: (if .fixed then (.fixed | canon_ver) else null end)
	})' "$NORM/filtered.jsonl" >"$OUT/findings.json"

# ---------------------------------------------------------------------------
# summary + fix plan
# ---------------------------------------------------------------------------

jq -L "$NORM" --arg repo "$REPO_NAME" --arg commit "$COMMIT" --arg branch "$BRANCH" \
	--arg stamp "$STAMP" --arg phases "$PHASES" --arg out "$OUT" 'include "lib";
	def rank: { "CRITICAL": 4, "HIGH": 3, "MEDIUM": 2, "LOW": 1, "INFO": 0 }[.] // 0;
	(map(select(.local_only | not))) as $live
	| {
		repo: $repo, branch: $branch, commit: $commit, stamp: $stamp,
		phases: ($phases | split(",")), out: $out,
		total: ($live | length),
		suppressed_local_only: (map(select(.local_only)) | length),
		by_severity: ($live | group_by(.severity) | map({ key: .[0].severity, value: length }) | from_entries),
		by_phase: ($live | group_by(.phase) | map({ key: .[0].phase, value: length }) | from_entries),
		fix_plan: (
			$live
			| map(select(.phase == "deps" or .phase == "image"))
			| group_by([(.ecosystem // "?"), ((.package // "?") | ascii_downcase), (.version | vgroup)])
			| map({
				ecosystem: (.[0].ecosystem // "?"),
				package: (.[0].package // "?"),
				version: ([.[] | .version // "?"] | max_by(length)),
				# Only npm audit and dotnet list actually know prod-vs-dev; trivy and
				# osv leave scope null. An explicit "dev" therefore wins over silence.
				scope: ([.[] | .scope // empty] | unique
				        | if index("prod") then "prod" elif index("dev") then "dev" else "prod" end),
				direct: ([.[] | .direct // false] | any),
				severity: ([.[] | .severity] | sort_by(rank) | last),
				count: ([.[] | .id] | unique | length),
				fixed: ([.[] | select(.fixed != null) | .fixed] | if length == 0 then null else (max_by(vkey)) end),
				fix_via: ([.[] | .fix_via // empty] | unique | first),
				major_bump: ([.[] | .major_bump // false] | any),
				ids: ([.[] | .id] | unique | sort),
				where: ([.[] | .file // .image // empty] | unique | .[0:3]),
				tools: ([.[] | .tool] | unique)
			})
			| sort_by((.severity | rank), .package) | reverse
		),
		top: (
			$live | map(select(.phase != "deps" and .phase != "image"))
			| group_by([.phase, .id, (.file // ""), (.line // 0)]) | map(.[0])
			| sort_by(.severity | rank) | reverse
			| map({ severity, phase, id, title, file, line, tool })
		)
	}' "$OUT/findings.json" >"$OUT/summary.json"

# ---------------------------------------------------------------------------
# fix enrichment
#
# Some auditors name an advisory without naming its fix (`dotnet list
# --vulnerable` is the notable one). A package with no fix version is unactionable,
# so ask OSV directly for anything still missing one. Canonical ecosystem names
# above are already OSV's own spellings.
# ---------------------------------------------------------------------------

enrich_fixes() {
	local eco pkg ver body fix count=0
	: >"$NORM/enriched.jsonl"
	while IFS=$'\t' read -r eco pkg ver; do
		[[ -z $pkg || $count -ge 60 ]] && continue
		count=$((count + 1))
		body=$(jq -nc --arg n "$pkg" --arg e "$eco" --arg v "$ver" \
			'{package: {name: $n, ecosystem: $e}, version: $v}')
		# Per advisory, the minimum fix above the installed version; across advisories,
		# the maximum of those — the single version that clears every CVE at once.
		fix=$(curl -sS -m 15 -X POST https://api.osv.dev/v1/query -d "$body" 2>/dev/null |
			jq -L "$NORM" -r --arg v "$ver" --arg p "$pkg" 'include "lib";
				($v | vkey) as $iv
				| [ .vulns[]?
				    | [ .affected[]? | select(.package.name == $p)
				        | .ranges[]?.events[]?.fixed // empty ]
				    | map(select(vkey > $iv))
				    | if length == 0 then empty else (min_by(vkey)) end ]
				| if length == 0 then "" else (max_by(vkey)) end' 2>/dev/null)
		[[ -z $fix ]] && continue
		jq -nc --arg e "$eco" --arg p "$pkg" --arg v "$ver" --arg f "$fix" \
			'{ecosystem: $e, package: $p, version: $v, fixed: $f}' >>"$NORM/enriched.jsonl"
	done < <(jq -r '.fix_plan[] | select(.fixed == null and .ecosystem != "os")
	                | "\(.ecosystem)\t\(.package)\t\(.version)"' "$OUT/summary.json")

	[[ -s $NORM/enriched.jsonl ]] || return
	jq -s '.' "$NORM/enriched.jsonl" >"$NORM/enriched.json"
	jq --slurpfile add "$NORM/enriched.json" '
		($add[0] | map({ key: (.ecosystem + "\u0000" + .package + "\u0000" + .version), value: .fixed })
		         | from_entries) as $fixes
		| .fix_plan |= map(
			if .fixed then .
			else (($fixes[.ecosystem + "\u0000" + .package + "\u0000" + .version]) as $f
			      | if $f then (.fixed = $f | .fix_source = "osv.dev") else . end)
			end)' "$OUT/summary.json" >"$NORM/summary.patched.json" &&
		mv "$NORM/summary.patched.json" "$OUT/summary.json"
	log "fix enrichment: $(jq 'length' "$NORM/enriched.json") package(s) resolved via OSV"
}
enrich_fixes

# ---------------------------------------------------------------------------
# report.md
# ---------------------------------------------------------------------------

{
	printf '# Vulnerability scan — %s\n\n' "$REPO_NAME"
	printf -- '- repo: `%s` (`%s` @ `%s`)\n' "$REPO" "$BRANCH" "$COMMIT"
	printf -- '- scanned: %s\n' "$(date -Iseconds)"
	printf -- '- ecosystems: %s\n' "${ECOSYSTEMS[*]:-none detected}"
	printf -- '- phases: %s\n' "$PHASES"
	printf -- '- semgrep packs: %s\n' "${SEMGREP_PACKS[*]}"
	[[ ${#IMAGES[@]} -gt 0 ]] && printf -- '- images: %s\n' "${IMAGES[*]}"
	[[ ${#SKIPS[@]} -gt 0 ]] && printf -- '- skipped: %s\n' "${SKIPS[*]}"
	printf '\n## Scanners\n\n'
	report_tools 2>&1 | sed 's/^  /- /'

	printf '\n## Totals\n\n'
	jq -r '"- findings: \(.total)  (suppressed local-only: \(.suppressed_local_only))",
	       "- by severity: " + ([.by_severity | to_entries[] | "\(.key)=\(.value)"] | join(", ")),
	       "- by phase: " + ([.by_phase | to_entries[] | "\(.key)=\(.value)"] | join(", "))' "$OUT/summary.json"

	printf '\n## Dependency fix plan\n\n'
	printf '| sev | ecosystem | package | current | fix to | scope | dep | CVEs |\n'
	printf '|---|---|---|---|---|---|---|---|\n'
	jq -r '.fix_plan[] | "| \(.severity) | \(.ecosystem) | `\(.package)` | \(.version) | \(.fixed // "—") | \(.scope) | \(if .direct then "direct" else "transitive" end) | \(.count) |"' "$OUT/summary.json"

	printf '\n### Advisories per package\n\n'
	jq -r '.fix_plan[] | "- **\(.package)** \(.version) → \(.fixed // "no fix listed") [\(.scope), \(.severity)]\n  - " + (.ids | join(", ")) + "\n  - seen in: " + (.where | join(", "))' "$OUT/summary.json"

	printf '\n## Code, secrets, and IaC findings\n\n'
	printf '| sev | phase | rule | location | detail |\n'
	printf '|---|---|---|---|---|\n'
	jq -r '.top[] | "| \(.severity) | \(.phase) | `\(.id)` | \(.file // "-"):\(.line // "") | \(.title // "" | gsub("\\|"; "/") | .[0:120]) |"' "$OUT/summary.json"

	printf '\n## Suppressed (local-only, gitignored — cannot leak)\n\n'
	jq -r 'map(select(.local_only)) | group_by(.file) | map("- `\(.[0].file)` — \(length) hit(s): " + ([.[] | .id] | unique | join(", "))) | .[]' "$OUT/findings.json"

	printf '\n## Raw output\n\n- `%s`\n' "$RAW"
} >"$OUT/report.md"

log "report: $OUT/report.md"
ev --arg ev result --arg out "$OUT" \
	--argjson total "$(jq '.total' "$OUT/summary.json")" \
	'{ev: $ev, out: $out, total: $total}'
printf '%s\n' "$OUT"

# ---------------------------------------------------------------------------
# exit status
# ---------------------------------------------------------------------------

[[ -z $FAIL_ON ]] && exit 0
threshold=0
i=0
for s in $SEV_ORDER; do
	[[ $s == "$FAIL_ON" ]] && threshold=$i
	i=$((i + 1))
done
count=$(jq --argjson t "$threshold" '
	def rank: { "INFO": 0, "LOW": 1, "MEDIUM": 2, "HIGH": 3, "CRITICAL": 4 }[.] // 0;
	[.[] | select((.local_only | not) and (.severity | rank) >= $t)] | length' "$OUT/findings.json")
[[ ${count:-0} -gt 0 ]] && { log "$count finding(s) >= $FAIL_ON"; exit 1; }
exit 0
