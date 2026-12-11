/**
 * vuln-scan — /scan: an interactive scanner TUI that fills in while it scans.
 *
 * scan.sh (skills/vuln-scan/scan.sh) owns all scanning and normalization; it stays
 * usable from a plain terminal or CI. This extension is presentation only.
 *
 *   /scan            open the live view: scanner board + findings as they land
 *   /scan view       browse the last scan — no rescan
 *   /scan diff       what changed since the previous run in this repo
 *   /scan triage     scan, then hand the findings to the model
 *   /scan install|check
 *
 * Control flow matters here: the view is opened FIRST and the scan runs inside it,
 * because a command handler that awaits a subprocess paints nothing — widget and
 * status updates never reach the screen until it returns. A live component that
 * calls tui.requestRender() is the only thing that animates.
 *
 * Progress arrives as @@VS-prefixed NDJSON from scan.sh --progress. Each tool
 * publishes its own normalized part file on completion, so findings appear per
 * scanner instead of all at the end.
 *
 * Runtime objects are typed structurally rather than imported from
 * @oh-my-pi/pi-coding-agent: the agent directory has no node_modules, so an import
 * would resolve at load time but never type-check here.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// runtime surface
// ---------------------------------------------------------------------------

type NotifyLevel = "info" | "warning" | "error";
interface Component {
	render(width: number): readonly string[];
	handleInput?(data: string): void;
	invalidate?(): void;
	dispose?(): void;
}
interface OverlayHandle {
	hide(): void;
}
interface TuiLike {
	requestRender?(): void;
	showOverlay?(component: Component, options?: Record<string, unknown>): OverlayHandle;
	terminal?: { rows?: number };
}
interface ThemeLike {
	fg(color: string, text: string): string;
}
interface KeybindingsLike {
	matches(data: string, action: string): boolean;
}
interface Ui {
	notify(message: string, level: NotifyLevel): void;
	setStatus(key: string, text: string): void;
	custom<T>(
		factory: (tui: TuiLike, theme: ThemeLike, keybindings: KeybindingsLike, done: (result: T) => void) => Component,
		options?: { overlay?: boolean },
	): Promise<T>;
}
interface CommandCtx {
	cwd: string;
	hasUI?: boolean;
	ui: Ui;
}
interface ToolCtx {
	cwd?: string;
}
interface TextContent {
	type: "text";
	text: string;
}
interface ToolResult {
	content: TextContent[];
	details?: Record<string, unknown>;
}
interface ZodField {
	optional(): ZodField;
	describe(text: string): ZodField;
}
interface ZodBuilder {
	object(shape: Record<string, ZodField>): unknown;
	string(): ZodField;
	array(inner: ZodField): ZodField;
}
interface ScanParams {
	repo?: string;
	phases?: string;
	images?: string[];
	skip?: string[];
	failOn?: string;
}
interface Host {
	zod: ZodBuilder;
	registerCommand(name: string, def: { description: string; handler: (args: string, ctx: CommandCtx) => Promise<void> }): void;
	registerTool(def: {
		name: string;
		label: string;
		description: string;
		parameters: unknown;
		execute(
			id: string,
			params: ScanParams,
			signal: AbortSignal | undefined,
			onUpdate: ((update: { content: TextContent[] }) => void) | undefined,
			ctx: ToolCtx | undefined,
		): Promise<ToolResult>;
	}): void;
	registerMessageRenderer(
		customType: string,
		factory: (message: { content?: string }, state: { expanded?: boolean }, theme: ThemeLike) => Component,
	): void;
	sendMessage(
		message: { customType: string; content: string; display: boolean; attribution: "user" | "assistant" },
		options: { triggerTurn: boolean },
	): void;
}

// ---------------------------------------------------------------------------
// scan data
// ---------------------------------------------------------------------------

type Finding = {
	tool: string;
	phase: string;
	severity: string;
	id: string;
	title?: string;
	ecosystem?: string;
	package?: string;
	version?: string;
	fixed?: string | null;
	scope?: string;
	file?: string;
	line?: number;
	image?: string;
	url?: string;
	cwe?: string;
	match?: string;
	commit?: string;
	/** npm node paths; reveals the parent when the package could not be hoisted */
	via?: string;
	local_only?: boolean;
};
type FixRow = {
	ecosystem: string;
	package: string;
	version: string;
	fixed?: string | null;
	fix_via?: string | null;
	fix_source?: string;
	scope: string;
	direct: boolean;
	severity: string;
	count: number;
	major_bump?: boolean;
	ids: string[];
	where: string[];
	tools: string[];
};
type Summary = {
	repo: string;
	branch: string;
	commit: string;
	total: number;
	suppressed_local_only: number;
	by_severity: Record<string, number>;
	by_phase: Record<string, number>;
	fix_plan: FixRow[];
	top: Finding[];
	out: string;
};
type Scan = { summary: Summary; findings: Finding[]; out: string };
type ScanRun = { code: number; stdout: string; stderr: string };
type ToolState = "queued" | "running" | "done";
type ToolRow = { name: string; state: ToolState; seconds?: number; count?: number };
type Board = {
	repo: string;
	branch: string;
	commit: string;
	phases: string[];
	ecosystems: string[];
	images: string[];
	tools: ToolRow[];
	note: string;
	/** last human log line — shown only once every scanner is done, where the
	 *  board would otherwise sit frozen through triage and fix enrichment */
	log?: string;
	startedAt: number;
	finishedAt?: number;
};

// ---------------------------------------------------------------------------
// palette
//
// Raw SGR rather than theme colour names: severity and ecosystem need a stable,
// predictable mapping, and theme.fg only guarantees a handful of semantic names.
// ---------------------------------------------------------------------------

const R = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const OK = "\x1b[38;5;114m";
const ACCENT = "\x1b[38;5;81m";
const SEV_COLOR: Record<string, string> = {
	CRITICAL: "\x1b[1;38;5;199m",
	HIGH: "\x1b[38;5;203m",
	MEDIUM: "\x1b[38;5;214m",
	LOW: "\x1b[38;5;74m",
	INFO: "\x1b[38;5;245m",
};
const ECO_COLOR: Record<string, string> = {
	NuGet: "\x1b[38;5;141m",
	npm: "\x1b[38;5;210m",
	PyPI: "\x1b[38;5;75m",
	Go: "\x1b[38;5;44m",
	"crates.io": "\x1b[38;5;173m",
	Maven: "\x1b[38;5;178m",
	RubyGems: "\x1b[38;5;168m",
	Packagist: "\x1b[38;5;104m",
	os: "\x1b[38;5;245m",
};
const SEV_RANK: Record<string, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1, INFO: 0 };
const SEV_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"];
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const EVENT_PREFIX = "@@VS ";
const STATE_ROOT = join(homedir(), ".local", "state", "vuln-scan");
const TICK_MS = 90;

/**
 * Mirror of canon_eco in scan.sh, for preliminary rows read straight from a part
 * file: without it, rows appear as "golang"/"deb" mid-scan and rename themselves
 * to "Go"/"os" when the final normalized set replaces them.
 */
function canonEco(raw: string | undefined): string | undefined {
	if (!raw) return raw;
	const e = raw.toLowerCase();
	if (/^(npm|node)/.test(e)) return "npm";
	if (/^(nuget|dotnet)/.test(e)) return "NuGet";
	if (/^(pypi|python|pip)/.test(e)) return "PyPI";
	if (/^(go|golang|gomod)$/.test(e)) return "Go";
	if (/^(crates|cargo|rust)/.test(e)) return "crates.io";
	if (/^(maven|java|gradle)/.test(e)) return "Maven";
	if (/^(rubygems|gem|ruby)/.test(e)) return "RubyGems";
	if (/^(packagist|composer|php)/.test(e)) return "Packagist";
	if (/^(os|deb|rpm|apk|dpkg|alpine|ubuntu|debian)/.test(e)) return "os";
	return raw;
}

function visibleWidth(s: string): number {
	return s.replace(ANSI_RE, "").length;
}

/** Pad to `w` columns ignoring escape sequences, which have no display width. */
function pad(s: string, w: number): string {
	const diff = w - visibleWidth(s);
	return diff > 0 ? s + " ".repeat(diff) : s;
}

function clip(s: string, w: number): string {
	if (visibleWidth(s) <= w) return s;
	let out = "";
	let shown = 0;
	let i = 0;
	while (i < s.length && shown < w - 1) {
		const esc = s.slice(i).match(/^\x1b\[[0-9;]*m/);
		if (esc) {
			out += esc[0];
			i += esc[0].length;
			continue;
		}
		out += s[i];
		shown++;
		i++;
	}
	return `${out}…${R}`;
}

function sevBadge(sev: string): string {
	return `${SEV_COLOR[sev] ?? ""}${pad(sev, 8)}${R}`;
}

function ecoBadge(eco: string): string {
	return `${ECO_COLOR[eco] ?? ""}${pad(eco, 10)}${R}`;
}

function severityStrip(counts: Record<string, number>): string {
	return SEV_ORDER.filter((s) => counts[s])
		.map((s) => `${SEV_COLOR[s]}●${R} ${counts[s]} ${SEV_COLOR[s]}${s}${R}`)
		.join("   ");
}

function tally(findings: Finding[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
	return counts;
}

// ---------------------------------------------------------------------------
// running scan.sh
// ---------------------------------------------------------------------------

function scriptPath(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		join(here, "..", "skills", "vuln-scan", "scan.sh"),
		join(homedir(), ".omp", "agent", "skills", "vuln-scan", "scan.sh"),
	];
	return candidates.find(existsSync) ?? candidates[0];
}

type ScanHandle = { done: Promise<ScanRun>; cancel(): void };

/**
 * Launch scan.sh. Structured @@VS events go to `onEvent`; the rest of stderr is
 * the human log. Returns a handle so a UI can cancel a scan in flight.
 */
function startScan(args: string[], cwd: string, onEvent: (event: Record<string, unknown>) => void, onLog: (line: string) => void): ScanHandle {
	const { promise, resolve } = Promise.withResolvers<ScanRun>();
	let child: ChildProcess;
	try {
		// detached puts the script in its own process group so cancelling can signal
		// the whole tree; killing just the bash PID orphans every parallel scanner.
		child = spawn(scriptPath(), ["--progress", ...args], {
			cwd,
			detached: true,
			env: { ...process.env, PATH: `${join(homedir(), ".local", "bin")}:${process.env.PATH ?? ""}` },
		});
	} catch (err) {
		resolve({ code: -1, stdout: "", stderr: String(err) });
		return { done: promise, cancel: () => {} };
	}
	let stdout = "";
	let stderr = "";
	let pending = "";
	child.stdout?.on("data", (d: Buffer) => {
		stdout += d.toString();
	});
	child.stderr?.on("data", (d: Buffer) => {
		const chunk = d.toString();
		stderr += chunk;
		pending += chunk;
		const lines = pending.split("\n");
		pending = lines.pop() ?? "";
		for (const line of lines) {
			if (line.startsWith(EVENT_PREFIX)) {
				try {
					onEvent(JSON.parse(line.slice(EVENT_PREFIX.length)) as Record<string, unknown>);
				} catch {
					// a truncated event is not worth failing a scan over
				}
				continue;
			}
			const trimmed = line.replace(/^\[\d\d:\d\d:\d\d\]\s*/, "").trim();
			if (trimmed) onLog(trimmed);
		}
	});
	child.on("error", (err) => resolve({ code: -1, stdout, stderr: `${stderr}${err.message}` }));
	child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
	return {
		done: promise,
		cancel: () => {
			// Negative pid signals the process group, taking every parallel scanner
			// with it. The single-pid kill is the fallback for a platform that
			// rejected the group signal.
			try {
				if (child.pid) process.kill(-child.pid, "SIGTERM");
			} catch {
				try {
					child.kill("SIGTERM");
				} catch {
					// already gone
				}
			}
		},
	};
}

function loadScan(out: string): Scan | undefined {
	const summaryPath = join(out, "summary.json");
	const findingsPath = join(out, "findings.json");
	if (!existsSync(summaryPath) || !existsSync(findingsPath)) return undefined;
	try {
		return {
			summary: JSON.parse(readFileSync(summaryPath, "utf8")) as Summary,
			findings: JSON.parse(readFileSync(findingsPath, "utf8")) as Finding[],
			out,
		};
	} catch {
		return undefined;
	}
}

/** Read one tool's part file (JSONL) published the moment that tool finished. */
function loadPart(file: string): Finding[] {
	try {
		return readFileSync(file, "utf8")
			.split("\n")
			.filter((l) => l.startsWith("{"))
			.map((l) => JSON.parse(l) as Finding)
			.map((f) => ({ ...f, ecosystem: canonEco(f.ecosystem) }));
	} catch {
		return [];
	}
}

/** Timestamped run directories for a repo, newest first. */
function runDirs(repo: string): string[] {
	const root = join(STATE_ROOT, repo);
	if (!existsSync(root)) return [];
	return readdirSync(root)
		.filter((n) => /^\d{8}-\d{6}$/.test(n))
		.sort()
		.reverse()
		.map((n) => join(root, n));
}

// ---------------------------------------------------------------------------
// row formatting, shared by the view, the digest, and the diff
// ---------------------------------------------------------------------------

function fixRowLine(r: FixRow, width: number, nameW: number): string {
	const fix = r.fixed ? `${OK}${r.fixed}${R}` : `${DIM}no fix${R}`;
	const bump = r.major_bump ? ` ${SEV_COLOR.MEDIUM}⚠major${R}` : "";
	const dep = r.direct ? "direct" : "transitive";
	const cves = `${r.count} ${r.count === 1 ? "CVE" : "CVEs"}`;
	return clip(
		`  ${sevBadge(r.severity)} ${ecoBadge(r.ecosystem)} ${pad(r.package, nameW)} ${DIM}${r.version}${R} → ${fix}${bump}  ${DIM}${dep}, ${cves}${R}`,
		width,
	);
}

function findingLine(f: Finding, width: number): string {
	const at = f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : (f.image ?? "");
	// A bare advisory id is unreadable for a dependency finding: GHSA-xxx against
	// "Mdm.IntegrationTests.csproj" says nothing about which package is at fault.
	const subject = f.package ? `${ecoBadge(f.ecosystem ?? "?")} ${f.package}${f.version ? `${DIM} ${f.version}${R}` : ""} ` : "";
	return clip(`  ${sevBadge(f.severity)} ${DIM}${pad(f.phase, 8)}${R} ${subject}${DIM}${f.id} · ${at}${R}`, width);
}

function chunkList(items: string[], per: number): string[][] {
	const out: string[][] = [];
	for (let i = 0; i < items.length; i += per) out.push(items.slice(i, i + per));
	return out;
}

function wrap(text: string, width: number): string[] {
	const words = text.split(/\s+/);
	const lines: string[] = [];
	let cur = "";
	for (const w of words) {
		if (cur.length + w.length + 1 > width) {
			if (cur) lines.push(cur);
			cur = w;
			continue;
		}
		cur = cur ? `${cur} ${w}` : w;
	}
	if (cur) lines.push(cur);
	return lines;
}

// ---------------------------------------------------------------------------
// digest (transcript record)
// ---------------------------------------------------------------------------

function digestLines(scan: Scan, width: number, expanded: boolean, elapsedMs?: number): string[] {
	const s = scan.summary;
	const lines: string[] = [];
	const took = elapsedMs ? ` ${DIM}· ${(elapsedMs / 1000).toFixed(0)}s${R}` : "";
	lines.push(`${BOLD}Vulnerability scan${R}  ${s.repo} ${DIM}${s.branch}@${s.commit}${R}  ${BOLD}${s.total}${R} findings${took}`);
	lines.push(`  ${severityStrip(s.by_severity)}`);
	const phases = Object.entries(s.by_phase)
		.map(([k, v]) => `${k} ${v}`)
		.join(" · ");
	const supp = s.suppressed_local_only ? `  ${DIM}(${s.suppressed_local_only} local-only suppressed)${R}` : "";
	lines.push(`  ${DIM}${phases}${R}${supp}`);

	const app = s.fix_plan.filter((r) => r.ecosystem !== "os");
	// Within one severity, the package carrying more CVEs is the bigger win.
	const bySeverityThenCount = (a: FixRow, b: FixRow) => (SEV_RANK[b.severity] ?? 0) - (SEV_RANK[a.severity] ?? 0) || b.count - a.count;
	const prod = app.filter((r) => r.scope === "prod").sort(bySeverityThenCount);
	const dev = app.filter((r) => r.scope !== "prod").sort(bySeverityThenCount);
	const nameW = Math.min(44, Math.max(...app.map((r) => r.package.length), 10));

	if (prod.length > 0) {
		lines.push("", `${BOLD}Ships to production${R} ${DIM}(${prod.length})${R}`);
		for (const r of prod) lines.push(fixRowLine(r, width, nameW));
	}
	if (dev.length > 0) {
		lines.push("", `${BOLD}Dev / test only${R} ${DIM}(${dev.length})${R}`);
		for (const r of expanded ? dev : dev.slice(0, 4)) lines.push(fixRowLine(r, width, nameW));
		if (!expanded && dev.length > 4) lines.push(`  ${DIM}… ${dev.length - 4} more — /scan view${R}`);
	}

	const os = s.fix_plan.filter((r) => r.ecosystem === "os");
	if (os.length > 0) {
		lines.push("", `${BOLD}Base image${R} ${DIM}${os.length} OS packages${R}  ${severityStrip(tally(os as unknown as Finding[]))}`);
		if (expanded) for (const r of os) lines.push(fixRowLine(r, width, nameW));
		else lines.push(`  ${DIM}rebuild on a newer base tag${R}`);
	}

	if (s.top.length > 0) {
		lines.push("", `${BOLD}Code, secrets, IaC${R} ${DIM}(${s.top.length})${R}`);
		for (const f of expanded ? s.top : s.top.slice(0, 6)) lines.push(findingLine(f, width));
		if (!expanded && s.top.length > 6) lines.push(`  ${DIM}… ${s.top.length - 6} more — /scan view${R}`);
	}

	lines.push("", `${DIM}/scan view to browse all ${s.total} · ${scan.out}/report.md${R}`);
	return lines;
}

// ---------------------------------------------------------------------------
// handoff to an agent
// ---------------------------------------------------------------------------

/**
 * A brief, not a patch. Each selected row needs a different action — direct bump,
 * parent bump, pin, parent removal, or a base-image tag — so the useful thing to
 * generate is precise context plus the constraints that stop the obvious mistakes
 * (pinning a runtime pack, blind-pinning a transitive, hand-editing a lockfile).
 */
function buildFixBrief(rows: FixRow[], findings: Finding[], scan: Scan): string {
	const s = scan.summary;
	const out: string[] = [
		`Fix these vulnerable dependencies in \`${s.repo}\` (${s.branch}@${s.commit}).`,
		"",
		`Scan data: \`${scan.out}/findings.json\` — run \`/scan diff\` when done to prove the advisories cleared.`,
	];

	const byEco: Record<string, FixRow[]> = {};
	for (const r of rows) (byEco[r.ecosystem] ??= []).push(r);

	for (const [eco, list] of Object.entries(byEco)) {
		out.push("", `## ${eco} (${list.length})`);
		for (const r of list) {
			const facts = [r.scope, r.direct ? "direct" : "TRANSITIVE", `${r.count} ${r.count === 1 ? "advisory" : "advisories"}`];
			if (r.major_bump) facts.push("MAJOR bump");
			out.push(`- **${r.package}** ${r.version} → ${r.fixed ?? "no published fix"} · ${facts.join(" · ")}`);
			if (r.where.length > 0) out.push(`  - seen in: ${r.where.join(", ")}`);
			if (r.fix_via && r.fix_via !== r.package) out.push(`  - npm reports the upgrade is driven by \`${r.fix_via}\``);
			// Nested node paths are the one place a parent is directly observable;
			// hoisted packages need `npm ls` / `dotnet nuget why` instead.
			const chains = [...new Set(findings.filter((f) => f.package === r.package && f.via && f.via.includes("/node_modules/")).map((f) => f.via as string))];
			if (chains.length > 0) out.push(`  - dependency path: ${chains.join(", ")}`);
			out.push(`  - ${r.ids.slice(0, 12).join(", ")}${r.ids.length > 12 ? `, +${r.ids.length - 12} more` : ""}`);
		}
	}

	out.push(
		"",
		"## Constraints",
		"- **Direct** dependency: bump the declared version in the manifest.",
		"- **Transitive**: identify the parent first — `dotnet nuget why <project> <package>` or `npm ls <package>`. Prefer bumping the parent. Add an explicit pin/override only when no parent bump exists, and if the parent is dead/unused, remove it rather than pinning around it.",
		"- Never hand-edit a lockfile; change the manifest and let the package manager resolve.",
		"- `MAJOR bump` rows are semver-major: read the changelog and expect API changes rather than bumping blindly.",
		"- `dev` scope does not ship, but commercial scanners still flag it; treat it as lower priority, not as noise.",
		"- Verify with the repo's own build/test path before reporting done.",
	);

	// Both classes live in the container base image, but the wrong-turn differs: an
	// agent would look for an OS package in a manifest that never mentions it, and
	// would "fix" a runtime pack by pinning a PackageReference that must not exist.
	const osRows = rows.filter((r) => r.ecosystem === "os");
	const runtimeRows = rows.filter((r) => r.ecosystem !== "os" && /^Microsoft\.(NETCore|AspNetCore)\.App/.test(r.package));
	if (osRows.length + runtimeRows.length > 0) {
		out.push("", "## These are NOT package edits — they come from the container base image");
		if (osRows.length > 0) {
			out.push(
				`- OS packages (${osRows.map((r) => `\`${r.package}\``).join(", ")}) are installed by the base image distro. This repo declares none of them, so there is nothing to edit in a manifest.`,
			);
		}
		if (runtimeRows.length > 0) {
			out.push(
				`- ${runtimeRows.map((r) => `\`${r.package}\``).join(", ")} are .NET runtime packs shipped with the base image. Do NOT add a PackageReference for them — that pins a pack the SDK owns.`,
			);
		}
		out.push("- Fix both by bumping the base image tag in the repo-root dockerfile, then rebuild and rescan.");
	}
	return out.join("\n");
}

const HELP_LINES: string[] = [
	`${BOLD}KEYS${R}`,
	`  ${ACCENT}j/k${R} ↑↓ move      ${ACCENT}g/G${R} top/bottom     ${ACCENT}PgUp/PgDn${R} page`,
	`  ${ACCENT}tab${R} packages / findings          ${ACCENT}enter${R} detail for the current row`,
	`  ${ACCENT}space${R} select row  ${ACCENT}*${R} select all shown  ${ACCENT}-${R} clear selection`,
	`  ${ACCENT}f${R} send selection to the agent to fix (falls back to the current row)`,
	`  ${ACCENT}s${R} severity floor  ${ACCENT}p${R} phase (findings)  ${ACCENT}e${R} ecosystem  ${ACCENT}/${R} search`,
	`  ${ACCENT}c${R} scanner check   ${ACCENT}i${R} install missing   ${ACCENT}?${R} this help  ${ACCENT}q${R} quit / cancel scan`,
	"",
	`${BOLD}COMMANDS${R}`,
	`  ${ACCENT}/scan${R}          live scan, then browse the result`,
	`  ${ACCENT}/scan view${R}     browse the last scan without rescanning`,
	`  ${ACCENT}/scan diff${R}     new vs gone since the previous run in this repo`,
	`  ${ACCENT}/scan triage${R}   scan, then hand the findings to the model to separate`,
	`                 must-fix from noise ${DIM}(the only one that costs a model turn)${R}`,
	`  ${ACCENT}/scan check${R}    scanner versions, or MISSING ${DIM}(read-only, ~2s)${R}`,
	`  ${ACCENT}/scan install${R}  fetch missing scanners into ~/.local/bin ${DIM}(no sudo)${R}`,
	"",
	`${BOLD}READING THE ROWS${R}`,
	`  ${DIM}phases${R}   deps · sast · secrets · iac · image ${DIM}— all five by default${R}`,
	`  ${DIM}scope${R}    ${BOLD}prod${R} ships · ${BOLD}dev${R} test/build only ${DIM}(still flagged by Veracode)${R}`,
	`  ${DIM}eco${R}      ${BOLD}app${R} your dependencies · ${BOLD}os${R} base-image packages ${DIM}(fix via base tag)${R}`,
	`  ${DIM}fix to${R}   highest fix across the advisories, on the installed major line`,
];

// ---------------------------------------------------------------------------
// the view
// ---------------------------------------------------------------------------

type Mode = "packages" | "findings";

/** Side pane replacing the list: reference material and scanner maintenance. */
type Pane = "none" | "help" | "tools";

/** Callbacks the view needs from the host: it must not spawn or message directly. */
type ViewActions = {
	runTool?(flag: "--check" | "--install", onLine: (line: string) => void): Promise<string>;
	fix?(brief: string): void;
};

/**
 * One component for the whole lifecycle: it opens as a scanner board with an empty
 * list, appends each tool's findings as that tool publishes them, and becomes the
 * full browser when the normalized result lands. Navigation and filtering work
 * throughout, so the wait is never dead time.
 */
class ScanView implements Component {
	private mode: Mode = "findings";
	private modeTouched = false;
	private sevFloor = 0;
	private phase = "all";
	private eco = "app";
	private query = "";
	private searching = false;
	private cursor = 0;
	private scroll = 0;
	private detail = false;
	private frame = 0;
	private rows: (FixRow | Finding)[] = [];
	private prelim: Finding[] = [];
	private scan?: Scan;
	private failure?: string;
	private ticker?: NodeJS.Timeout;
	private selected = new Set<string>();
	private pane: Pane = "none";
	private paneScroll = 0;
	private toolsLines: string[] = [];
	private toolsBusy = false;
	private confirmInstall = false;

	constructor(
		private board: Board,
		private scanning: boolean,
		private tui: TuiLike,
		private keybindings: KeybindingsLike,
		private quit: () => void,
		private cancelScan?: () => void,
		private actions: ViewActions = {},
	) {
		if (this.scanning) {
			// Raw timer: a component has no managed scheduler here. The callback is
			// fully guarded and the interval is cleared on completion and on dispose.
			this.ticker = setInterval(() => {
				try {
					this.frame++;
					this.tui.requestRender?.();
				} catch {
					// never let a paint failure escape a timer callback
				}
			}, TICK_MS);
		}
		this.rebuild();
	}

	/** Fold in one tool's freshly published findings. */
	addPartial(findings: Finding[]): void {
		this.prelim.push(...findings);
		this.rebuild();
		this.tui.requestRender?.();
	}

	complete(scan: Scan | undefined, failure?: string): void {
		this.scan = scan;
		this.failure = failure;
		this.scanning = false;
		this.board.finishedAt = Date.now();
		clearInterval(this.ticker);
		this.ticker = undefined;
		// Packages is the actionable view, so land there unless the reader has already
		// chosen a mode themselves.
		if (scan && !this.modeTouched) this.mode = "packages";
		this.rebuild();
		this.tui.requestRender?.();
	}

	touch(): void {
		this.rebuild();
		this.tui.requestRender?.();
	}

	private get phases(): string[] {
		const present = new Set<string>();
		for (const f of this.activeFindings) present.add(f.phase);
		return ["all", ...[...present].sort()];
	}

	/**
	 * "app" leads because base-image OS packages outnumber your own dependencies
	 * roughly 4:1 and are fixed by one base-tag bump, not per package — they would
	 * otherwise bury the rows a reader can act on.
	 */
	private get ecosystems(): string[] {
		const present = new Set<string>();
		for (const r of this.scan?.summary.fix_plan ?? []) present.add(r.ecosystem);
		for (const f of this.prelim) if (f.ecosystem) present.add(f.ecosystem);
		return ["app", "all", ...[...present].sort()];
	}

	private get activeFindings(): Finding[] {
		return this.scan ? this.scan.findings.filter((f) => !f.local_only) : this.prelim;
	}

	private ecoMatches(eco: string | undefined): boolean {
		if (this.eco === "all") return true;
		if (this.eco === "app") return eco !== "os";
		return eco === this.eco;
	}

	private rebuild(): void {
		const q = this.query.toLowerCase();
		if (this.mode === "packages" && this.scan) {
			this.rows = this.scan.summary.fix_plan
				.filter((r) => (SEV_RANK[r.severity] ?? 0) >= this.sevFloor)
				.filter((r) => this.ecoMatches(r.ecosystem))
				.filter((r) => !q || `${r.package} ${r.ecosystem} ${r.ids.join(" ")}`.toLowerCase().includes(q))
				.sort((a, b) => {
					if (a.scope !== b.scope) return a.scope === "prod" ? -1 : 1;
					return (SEV_RANK[b.severity] ?? 0) - (SEV_RANK[a.severity] ?? 0) || b.count - a.count;
				});
		} else {
			this.rows = this.activeFindings
				.filter((f) => (SEV_RANK[f.severity] ?? 0) >= this.sevFloor)
				.filter((f) => this.phase === "all" || f.phase === this.phase)
				.filter((f) => this.ecoMatches(f.ecosystem))
				.filter((f) => !q || `${f.id} ${f.package ?? ""} ${f.file ?? ""} ${f.title ?? ""}`.toLowerCase().includes(q))
				.sort((a, b) => (SEV_RANK[b.severity] ?? 0) - (SEV_RANK[a.severity] ?? 0) || a.phase.localeCompare(b.phase));
		}
		this.cursor = Math.min(this.cursor, Math.max(0, this.rows.length - 1));
	}

	/** Scanner grid: every tool visible at once, three per line. */
	private boardLines(width: number): string[] {
		const cell = 30;
		const cols = Math.max(1, Math.min(4, Math.floor(width / cell)));
		const cells = this.board.tools.map((t) => {
			if (t.state === "done") {
				const n = t.count ?? 0;
				const count = n > 0 ? `${n}` : `${DIM}—${R}`;
				return `${OK}✔${R} ${pad(t.name, 13)} ${DIM}${pad(`${t.seconds ?? 0}s`, 4)}${R} ${count}`;
			}
			if (t.state === "running") return `${ACCENT}${SPINNER[this.frame % SPINNER.length]}${R} ${pad(t.name, 13)} ${DIM}running${R}`;
			return `${DIM}○ ${pad(t.name, 13)} queued${R}`;
		});
		const lines: string[] = [];
		for (const group of chunkList(cells, cols)) lines.push(`  ${group.map((c) => pad(c, cell)).join("")}`);
		return lines;
	}

	/** Stable identity for a row, so a selection survives refilter and the final swap. */
	private rowKey(row: FixRow | Finding): string {
		const f = row as Finding;
		if ("ids" in row) {
			const r = row as FixRow;
			return `pkg|${r.ecosystem}|${r.package}|${r.version}`;
		}
		return `fnd|${f.phase}|${f.id}|${f.package ?? ""}|${f.file ?? ""}|${f.line ?? ""}`;
	}

	/**
	 * Selected package rows, resolved against the final fix plan. Findings-mode
	 * selections are mapped back to their package so the brief always talks about
	 * packages and versions, never individual advisories.
	 */
	private selectedFixRows(): FixRow[] {
		const plan = this.scan?.summary.fix_plan ?? [];
		const picked = new Set<FixRow>();
		for (const r of plan) if (this.selected.has(this.rowKey(r))) picked.add(r);
		for (const f of this.activeFindings) {
			if (!this.selected.has(this.rowKey(f)) || !f.package) continue;
			const match = plan.find((r) => r.package === f.package && r.ecosystem === f.ecosystem);
			if (match) picked.add(match);
		}
		return [...picked];
	}

	private detailLines(width: number): string[] {
		const row = this.rows[this.cursor];
		if (!row) return [];
		const out: string[] = [];
		if (this.mode === "packages" && this.scan) {
			const r = row as FixRow;
			out.push(`${BOLD}${ecoBadge(r.ecosystem)} ${r.package}${R} ${DIM}${r.version}${R} → ${OK}${r.fixed ?? "no fix published"}${R}`);
			out.push(`  ${sevBadge(r.severity)} ${DIM}${r.scope}, ${r.direct ? "direct" : "transitive"} · reported by ${r.tools.join(", ")}${R}`);
			if (r.fix_via) out.push(`  ${DIM}upgrade via ${r.fix_via}${R}`);
			if (r.fix_source) out.push(`  ${DIM}fix version resolved from ${r.fix_source}${R}`);
			if (r.major_bump) out.push(`  ${SEV_COLOR.MEDIUM}⚠ major version bump — API breakage possible${R}`);
			out.push("", `  ${DIM}advisories (${r.ids.length}):${R}`);
			for (const chunk of chunkList(r.ids, Math.max(1, Math.floor((width - 6) / 22)))) out.push(`  ${chunk.join("  ")}`);
			out.push("", `  ${DIM}seen in: ${r.where.join(", ")}${R}`);
			return out;
		}
		const f = row as Finding;
		out.push(`${BOLD}${f.id}${R}  ${sevBadge(f.severity)} ${DIM}${f.phase} · ${f.tool}${R}`);
		if (f.title) out.push("", ...wrap(f.title, width - 4).map((l) => `  ${l}`));
		if (f.file) out.push("", `  ${DIM}location${R} ${f.file}${f.line ? `:${f.line}` : ""}`);
		if (f.image) out.push(`  ${DIM}image${R} ${f.image}`);
		if (f.package) out.push(`  ${DIM}package${R} ${f.package} ${f.version ?? ""}${f.fixed ? ` → ${OK}${f.fixed}${R}` : ""}`);
		if (f.cwe) out.push(`  ${DIM}cwe${R} ${f.cwe}`);
		if (f.match) out.push(`  ${DIM}match${R} ${f.match}`);
		if (f.commit) out.push(`  ${DIM}commit${R} ${f.commit}`);
		if (f.url) out.push(`  ${DIM}${f.url}${R}`);
		return out;
	}

	private headerLines(width: number): string[] {
		const b = this.board;
		const elapsed = (((b.finishedAt ?? Date.now()) - b.startedAt) / 1000).toFixed(0);
		const where = b.branch ? `${DIM}${b.branch}@${b.commit}${R}` : "";
		const out: string[] = [];
		if (this.scanning) {
			const spin = `${ACCENT}${SPINNER[this.frame % SPINNER.length]}${R}`;
			const done = b.tools.filter((t) => t.state === "done").length;
			// While scanners are live the board already says what is running, so the
			// header carries the count; once they are all done it is the only place
			// left to show that triage and fix enrichment are still working.
			const status = done < b.tools.length || b.tools.length === 0 ? `${done}/${b.tools.length} scanners` : (b.log ?? b.note ?? "triaging");
			out.push(clip(`${BOLD}vuln-scan${R} ${b.repo} ${where}  ${spin} ${status} ${DIM}${elapsed}s${R}`, width));
			out.push(...this.boardLines(width).map((l) => clip(l, width)));
			const counts = tally(this.prelim);
			const seen = this.prelim.length;
			out.push(
				clip(
					seen > 0
						? `  ${severityStrip(counts)}   ${DIM}${seen} so far (preliminary — dedupe and triage run at the end)${R}`
						: `  ${DIM}waiting for the first scanner to publish…${R}`,
					width,
				),
			);
			return out;
		}
		if (this.failure) {
			out.push(clip(`${BOLD}vuln-scan${R} ${b.repo}  ${SEV_COLOR.HIGH}${this.failure}${R}`, width));
			return out;
		}
		const s = this.scan?.summary;
		const supp = s?.suppressed_local_only ? `  ${DIM}(${s.suppressed_local_only} local-only suppressed)${R}` : "";
		// A scan this process ran has timings worth showing; one merely loaded from
		// disk does not, so it is dated instead of claiming an elapsed of 0s.
		const ranHere = b.tools.length > 0;
		const st = this.scan?.out.split("/").pop() ?? "";
		const dated = st.length >= 13 ? `${st.slice(0, 4)}-${st.slice(4, 6)}-${st.slice(6, 8)} ${st.slice(9, 11)}:${st.slice(11, 13)}` : st;
		const when = ranHere ? `in ${elapsed}s` : dated;
		out.push(clip(`${BOLD}vuln-scan${R} ${b.repo} ${where}  ${BOLD}${s?.total ?? 0}${R} findings ${DIM}${when}${R}`, width));
		out.push(clip(`  ${severityStrip(s?.by_severity ?? {})}${supp}`, width));
		if (ranHere) {
			const done = b.tools.filter((t) => t.state === "done");
			const slowest = [...done].sort((a, b2) => (b2.seconds ?? 0) - (a.seconds ?? 0))[0];
			out.push(clip(`  ${DIM}${done.length} scanners · slowest ${slowest?.name ?? "-"} ${slowest?.seconds ?? 0}s${R}`, width));
		}
		return out;
	}

	private paneLines(width: number, height: number): string[] {
		const body =
			this.pane === "help"
				? HELP_LINES
				: [
						`${BOLD}SCANNERS${R}${this.toolsBusy ? `  ${ACCENT}${SPINNER[this.frame % SPINNER.length]}${R} ${DIM}working…${R}` : ""}`,
						"",
						...(this.toolsLines.length > 0 ? this.toolsLines : [`  ${DIM}press c to check, i to install missing${R}`]),
					];
		const max = Math.max(0, body.length - height);
		this.paneScroll = Math.min(this.paneScroll, max);
		return body.slice(this.paneScroll, this.paneScroll + height).map((l) => clip(l, width));
	}

	render(width: number): readonly string[] {
		const rows = Math.max(10, (this.tui.terminal?.rows ?? 40) - 2);
		const header = this.headerLines(width);
		const packagesReady = this.scan !== undefined;

		if (this.pane !== "none") {
			const out = [...header, ""];
			out.push(...this.paneLines(width, Math.max(3, rows - out.length - 2)));
			out.push("", clip(`${DIM}esc close · j/k scroll${this.pane === "tools" ? " · c check · i install" : ""} · q quit${R}`, width));
			return out;
		}

		const tabs =
			this.mode === "packages"
				? `${BOLD}packages${R} ${DIM}| findings${R}`
				: `${DIM}${packagesReady ? "packages" : "packages (after scan)"} |${R} ${BOLD}findings${R}`;
		const floor = this.sevFloor > 0 ? SEV_ORDER[SEV_ORDER.length - 1 - this.sevFloor] : "all";
		const showPhase = this.mode === "findings";
		const filters = `${tabs}   ${DIM}sev${R} ${floor}${showPhase ? `  ${DIM}phase${R} ${this.phase}` : ""}  ${DIM}eco${R} ${this.eco}${this.query ? `  ${DIM}/${R}${this.query}` : ""}`;
		const out = [...header, "", clip(filters, width)];

		const detailBlock = this.detail ? this.detailLines(width) : [];
		const listHeight = Math.max(3, rows - out.length - detailBlock.length - 2);
		if (this.cursor < this.scroll) this.scroll = this.cursor;
		if (this.cursor >= this.scroll + listHeight) this.scroll = this.cursor - listHeight + 1;

		const nameW = packagesReady ? Math.min(40, Math.max(...this.scan!.summary.fix_plan.map((r) => r.package.length), 10)) : 10;
		const slice = this.rows.slice(this.scroll, this.scroll + listHeight);
		slice.forEach((row, i) => {
			const onCursor = this.scroll + i === this.cursor;
			const mark = this.selected.has(this.rowKey(row)) ? `${OK}✓${R}` : " ";
			const body = this.mode === "packages" && packagesReady ? fixRowLine(row as FixRow, width - 4, nameW) : findingLine(row as Finding, width - 4);
			out.push(`${onCursor ? `${ACCENT}▍${R}` : " "}${mark}${body}`);
		});
		if (this.rows.length === 0) out.push(`  ${DIM}${this.scanning ? "no findings published yet" : "nothing matches these filters"}${R}`);

		if (detailBlock.length > 0) out.push("", ...detailBlock.map((l) => clip(l, width)));
		const pos = this.rows.length > 0 ? `${this.cursor + 1}/${this.rows.length}` : "0/0";
		const sel = this.selected.size > 0 ? `  ${OK}${this.selected.size} selected${R}` : "";
		const confirm = this.confirmInstall ? `  ${SEV_COLOR.MEDIUM}press i again to install missing scanners${R}` : "";
		out.push(
			"",
			clip(
				this.searching
					? `${DIM}search:${R} ${this.query}${BOLD}▏${R}  ${DIM}enter accept · esc clear${R}`
					: `${DIM}${pos}${R}${sel}${confirm}  ${DIM}space select · f fix · ? help · ${this.scanning ? "q cancel" : "q quit"}${R}`,
				width,
			),
		);
		return out;
	}

	handleInput(data: string): void {
		if (this.searching) {
			if (data === "\r" || data === "\n") this.searching = false;
			else if (data === "\x1b") {
				this.searching = false;
				this.query = "";
			} else if (data === "\x7f") this.query = this.query.slice(0, -1);
			else if (!data.startsWith("\x1b")) this.query += data;
			this.touch();
			return;
		}
		// A pane owns esc and scrolling while it is open; q still always quits, so
		// there is never a mode you can get stuck in.
		if (this.pane !== "none") {
			if (data === "q") {
				if (this.scanning) this.cancelScan?.();
				this.quit();
				return;
			}
			if (data === "\x1b" || data === "?") this.pane = "none";
			else if (data === "j" || data === "\x1b[B") this.paneScroll++;
			else if (data === "k" || data === "\x1b[A") this.paneScroll = Math.max(0, this.paneScroll - 1);
			else if (data === "c" || data === "i") {
				// Running a scanner action from inside the help pane should show its
				// output, not leave the reader staring at the key list.
				this.pane = "tools";
				this.runScanners(data === "c" ? "--check" : "--install");
			}
			this.touch();
			return;
		}
		if (data === "q" || data === "\x1b" || this.keybindings.matches(data, "app.interrupt")) {
			if (this.scanning) this.cancelScan?.();
			this.quit();
			return;
		}
		if (data !== "i") this.confirmInstall = false;
		const last = this.rows.length - 1;
		if (data === "j" || data === "\x1b[B") this.cursor = Math.min(last, this.cursor + 1);
		else if (data === "k" || data === "\x1b[A") this.cursor = Math.max(0, this.cursor - 1);
		else if (data === "\x1b[6~") this.cursor = Math.min(last, this.cursor + 10);
		else if (data === "\x1b[5~") this.cursor = Math.max(0, this.cursor - 10);
		else if (data === "g") this.cursor = 0;
		else if (data === "G") this.cursor = Math.max(0, last);
		else if (data === "\t") {
			// Packages mode needs the merged fix plan, which only exists once the scan
			// has been triaged; before that the toggle is a no-op rather than a lie.
			if (this.scan) {
				this.mode = this.mode === "packages" ? "findings" : "packages";
				this.modeTouched = true;
			}
		} else if (data === "s") this.sevFloor = (this.sevFloor + 1) % 5;
		else if (data === "p") {
			const list = this.phases;
			this.phase = list[(list.indexOf(this.phase) + 1) % list.length];
		} else if (data === "e") {
			const list = this.ecosystems;
			this.eco = list[(list.indexOf(this.eco) + 1) % list.length];
		} else if (data === "/") {
			this.searching = true;
			this.query = "";
		} else if (data === " ") {
			const row = this.rows[this.cursor];
			if (row) {
				const key = this.rowKey(row);
				if (this.selected.has(key)) this.selected.delete(key);
				else this.selected.add(key);
				this.cursor = Math.min(last, this.cursor + 1);
			}
		} else if (data === "*") for (const row of this.rows) this.selected.add(this.rowKey(row));
		else if (data === "-") this.selected.clear();
		else if (data === "?") this.pane = "help";
		else if (data === "c") {
			this.pane = "tools";
			this.runScanners("--check");
		} else if (data === "i") {
			// Installing writes to ~/.local/bin and takes minutes; one keystroke should
			// not start it.
			if (!this.confirmInstall) this.confirmInstall = true;
			else {
				this.confirmInstall = false;
				this.pane = "tools";
				this.runScanners("--install");
			}
		} else if (data === "f") this.sendFix();
		else if (data === "\r" || data === "\n") this.detail = !this.detail;
		this.touch();
	}

	private runScanners(flag: "--check" | "--install"): void {
		if (this.toolsBusy || !this.actions.runTool) return;
		this.toolsBusy = true;
		this.toolsLines = [`  ${DIM}${flag === "--check" ? "checking scanners" : "installing missing scanners"}…${R}`];
		this.paneScroll = 0;
		this.actions
			.runTool(flag, (line) => {
				this.toolsLines.push(`  ${DIM}${line}${R}`);
				this.tui.requestRender?.();
			})
			.then((text) => {
				// Colour MISSING so a gap in coverage is visible at a glance.
				this.toolsLines = text.split("\n").map((l) => (l.includes("MISSING") ? `${SEV_COLOR.MEDIUM}${l}${R}` : l));
			})
			.catch((err: unknown) => {
				this.toolsLines = [`${SEV_COLOR.HIGH}  ${String(err)}${R}`];
			})
			.finally(() => {
				this.toolsBusy = false;
				this.tui.requestRender?.();
			});
	}

	/** Hand the selection (or the row under the cursor) to the agent as a brief. */
	private sendFix(): void {
		if (!this.scan || !this.actions.fix) return;
		let rows = this.selectedFixRows();
		if (rows.length === 0) {
			const row = this.rows[this.cursor];
			if (row && "ids" in row) rows = [row as FixRow];
			else if (row) {
				const f = row as Finding;
				const match = this.scan.summary.fix_plan.find((r) => r.package === f.package && r.ecosystem === f.ecosystem);
				if (match) rows = [match];
			}
		}
		if (rows.length === 0) return;
		this.actions.fix(buildFixBrief(rows, this.scan.findings, this.scan));
		this.quit();
	}

	dispose(): void {
		clearInterval(this.ticker);
		this.ticker = undefined;
	}
}

/** Static component: renders fixed lines, used for transcript messages. */
class Lines implements Component {
	constructor(private lines: string[]) {}

	render(width: number): readonly string[] {
		return this.lines.map((l) => clip(l, width));
	}
}

function applyEvent(board: Board, ev: Record<string, unknown>): void {
	const kind = String(ev.ev ?? "");
	if (kind === "init") {
		board.repo = String(ev.repo ?? board.repo);
		board.branch = String(ev.branch ?? "");
		board.commit = String(ev.commit ?? "");
		board.phases = Array.isArray(ev.phases) ? (ev.phases as string[]) : board.phases;
		board.ecosystems = Array.isArray(ev.ecosystems) ? (ev.ecosystems as string[]) : [];
		board.images = Array.isArray(ev.images) ? (ev.images as string[]) : [];
		board.tools = (Array.isArray(ev.tools) ? (ev.tools as string[]) : []).map((name) => ({ name, state: "queued" as ToolState }));
		board.note = board.ecosystems.length > 0 ? `${board.ecosystems.join(", ")}` : "scanning";
		return;
	}
	if (kind === "start" || kind === "done") {
		const name = String(ev.tool ?? "");
		let row = board.tools.find((t) => t.name === name);
		if (!row) {
			row = { name, state: "queued" };
			board.tools.push(row);
		}
		row.state = kind === "start" ? "running" : "done";
		if (kind === "done") {
			row.seconds = Number(ev.seconds ?? 0);
			row.count = Number(ev.count ?? 0);
		}
		return;
	}
	if (kind === "phase") board.note = String(ev.name ?? "");
}

function newBoard(repo: string): Board {
	return { repo, branch: "", commit: "", phases: [], ecosystems: [], images: [], tools: [], note: "starting", startedAt: Date.now() };
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

function diffLines(prev: Scan, next: Scan, width: number): string[] {
	const key = (f: Finding) => `${f.phase}|${f.id}|${f.package ?? ""}|${f.file ?? ""}`;
	const before = new Map(prev.findings.filter((f) => !f.local_only).map((f) => [key(f), f]));
	const after = new Map(next.findings.filter((f) => !f.local_only).map((f) => [key(f), f]));
	const added = [...after.values()].filter((f) => !before.has(key(f)));
	const fixed = [...before.values()].filter((f) => !after.has(key(f)));

	const lines = [
		`${BOLD}vuln-scan diff${R} ${next.summary.repo}  ${DIM}${prev.out.split("/").pop()} → ${next.out.split("/").pop()}${R}`,
		// Keys collapse the base-image/built-image duplicates, so this total is
		// intentionally lower than the raw finding count in the digest.
		`  ${SEV_COLOR.HIGH}+${added.length} new${R}   ${OK}-${fixed.length} gone${R}   ${DIM}${before.size} → ${after.size} distinct${R}`,
	];
	const rank = (f: Finding) => SEV_RANK[f.severity] ?? 0;
	if (added.length > 0) {
		lines.push("", `${BOLD}New${R}`);
		for (const f of added.sort((a, b) => rank(b) - rank(a)).slice(0, 20)) lines.push(findingLine(f, width));
		if (added.length > 20) lines.push(`  ${DIM}… ${added.length - 20} more${R}`);
	}
	if (fixed.length > 0) {
		lines.push("", `${BOLD}No longer reported${R}`);
		for (const f of fixed.sort((a, b) => rank(b) - rank(a)).slice(0, 10)) lines.push(findingLine(f, width));
		if (fixed.length > 10) lines.push(`  ${DIM}… ${fixed.length - 10} more${R}`);
	}
	if (added.length === 0 && fixed.length === 0) lines.push("", `  ${DIM}no change${R}`);
	return lines;
}

// ---------------------------------------------------------------------------
// extension
// ---------------------------------------------------------------------------

export default function vulnScan(pi: Host): void {
	const z = pi.zod;

	// The transcript keeps a readable digest as the message content and the run
	// directory in a marker, so the renderer can rebuild the rich view (and re-render
	// it expanded) without the payload carrying pre-formatted colour.
	pi.registerMessageRenderer("dev.omp.vuln-scan.report", (message, state) => {
		const marker = /vuln-scan:(\S+)/.exec(message.content ?? "");
		const scan = marker ? loadScan(marker[1]) : undefined;
		if (!scan) return new Lines((message.content ?? "").split("\n"));
		return new Lines(digestLines(scan, 160, state.expanded === true));
	});

	const postDigest = (scan: Scan, elapsed: number, triage: boolean) => {
		const digest = digestLines(scan, 160, false, elapsed).join("\n");
		const content = triage
			? `${digest}\n\nvuln-scan:${scan.out}\n\nTriage the findings above. Read \`${scan.out}/findings.json\` for detail and \`skill://vuln-scan\` for the triage rules. Separate what must be fixed before pushing from what is noise, and say why.`
			: `${digest}\n\nvuln-scan:${scan.out}`;
		pi.sendMessage({ customType: "dev.omp.vuln-scan.report", content, display: true, attribution: "user" }, { triggerTurn: triage });
	};

	// The view cannot spawn or message on its own; these are the only two things it
	// is allowed to ask the host to do.
	const viewActions = (ctx: CommandCtx): ViewActions => ({
		// trimEnd, not trim: the scanner table is indented and leading spaces align it.
		runTool: (flag, onLine) => startScan([flag], ctx.cwd, () => {}, onLine).done.then((res) => (res.stdout || res.stderr).trimEnd()),
		fix: (brief) => {
			pi.sendMessage({ customType: "dev.omp.vuln-scan.fix", content: brief, display: true, attribution: "user" }, { triggerTurn: true });
			ctx.ui.notify("vuln-scan: handed the selection to the agent", "info");
		},
	});

	pi.registerCommand("scan", {
		description: "Interactive vulnerability scan: /scan [view|diff|triage|install|check] [flags]",
		handler: async (args, ctx) => {
			if (!existsSync(scriptPath())) {
				ctx.ui.notify(`vuln-scan: scan.sh not found at ${scriptPath()}`, "error");
				return;
			}
			const argv = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const sub = argv[0] ?? "";
			const repoName = ctx.cwd.split("/").filter(Boolean).pop() ?? "repo";

			if (sub === "view" || sub === "diff") {
				const dirs = runDirs(repoName);
				const latest = dirs.length > 0 ? loadScan(dirs[0]) : undefined;
				if (!latest) {
					ctx.ui.notify("No previous scan for this repo — run /scan first.", "warning");
					return;
				}
				if (sub === "view") {
					const board = newBoard(repoName);
					board.branch = latest.summary.branch;
					board.commit = latest.summary.commit;
					await ctx.ui.custom<undefined>((tui, _theme, keybindings, done) => {
						let handle: OverlayHandle | undefined;
						const view = new ScanView(
							board,
							false,
							tui,
							keybindings,
							() => {
								handle?.hide();
								done(undefined);
							},
							undefined,
							viewActions(ctx),
						);
						view.complete(latest);
						if (typeof tui.showOverlay !== "function") return view;
						handle = tui.showOverlay(view, { anchor: "bottom-center", width: "100%", maxHeight: "100%", margin: 0, fullscreen: true });
						return {
							render: () => [],
							handleInput: (data: string) => view.handleInput(data),
							dispose: () => {
								view.dispose();
								handle?.hide();
							},
						};
					});
					return;
				}
				const prev = dirs.length > 1 ? loadScan(dirs[1]) : undefined;
				if (!prev) {
					ctx.ui.notify("Need two scans of this repo to diff.", "warning");
					return;
				}
				pi.sendMessage(
					{ customType: "dev.omp.vuln-scan.diff", content: diffLines(prev, latest, 160).join("\n"), display: true, attribution: "user" },
					{ triggerTurn: false },
				);
				return;
			}

			if (sub === "install" || sub === "check") {
				ctx.ui.notify(`vuln-scan: ${sub}…`, "info");
				const run = startScan([`--${sub}`], ctx.cwd, () => {}, () => {});
				const res = await run.done;
				pi.sendMessage(
					{
						customType: "dev.omp.vuln-scan.tools",
						content: `## vuln-scan scanners\n\n\`\`\`\n${(res.stdout || res.stderr).trim()}\n\`\`\``,
						display: true,
						attribution: "user",
					},
					{ triggerTurn: false },
				);
				return;
			}

			const triage = sub === "triage";
			const passthrough = triage ? argv.slice(1) : argv;
			const board = newBoard(repoName);

			// Headless clients get the old blocking path: there is no component to
			// animate, so waiting quietly and posting the digest is the honest behaviour.
			if (ctx.hasUI === false) {
				const run = startScan(passthrough, ctx.cwd, (ev) => applyEvent(board, ev), () => {});
				const res = await run.done;
				const out = res.stdout.trim().split("\n").pop()?.trim() ?? "";
				const scan = out ? loadScan(out) : undefined;
				if (!scan) {
					ctx.ui.notify(`vuln-scan failed (exit ${res.code})`, "error");
					return;
				}
				postDigest(scan, Date.now() - board.startedAt, triage);
				return;
			}

			await ctx.ui.custom<undefined>((tui, _theme, keybindings, done) => {
				let handle: OverlayHandle | undefined;
				let view: ScanView | undefined;
				const run = startScan(
					passthrough,
					ctx.cwd,
					(ev) => {
						applyEvent(board, ev);
						// A tool that just finished has already written its part file, so its
						// findings can be shown now rather than at the end of the run.
						if (ev.ev === "done" && typeof ev.file === "string" && Number(ev.count ?? 0) > 0) {
							view?.addPartial(loadPart(ev.file));
							return;
						}
						view?.touch();
					},
					(line) => {
						board.log = line.slice(0, 60);
					},
				);
				view = new ScanView(
					board,
					true,
					tui,
					keybindings,
					() => {
						handle?.hide();
						done(undefined);
					},
					run.cancel,
					viewActions(ctx),
				);
				const live = view;

				run.done.then((res) => {
					const out = res.stdout.trim().split("\n").pop()?.trim() ?? "";
					const scan = out ? loadScan(out) : undefined;
					if (!scan) {
						live.complete(undefined, `scan failed (exit ${res.code}) — ${res.stderr.trim().split("\n").pop() ?? ""}`);
						return;
					}
					live.complete(scan);
					postDigest(scan, Date.now() - board.startedAt, triage);
				});

				if (typeof tui.showOverlay !== "function") return view;
				handle = tui.showOverlay(view, { anchor: "bottom-center", width: "100%", maxHeight: "100%", margin: 0, fullscreen: true });
				return {
					render: () => [],
					handleInput: (data: string) => live.handleInput(data),
					dispose: () => {
						live.dispose();
						handle?.hide();
					},
				};
			});
		},
	});

	pi.registerTool({
		name: "vuln_scan",
		label: "Vulnerability Scan",
		description:
			"Run a local FOSS vulnerability scan of a repository: dependency/package CVEs across npm, NuGet, Go, PyPI, crates and more, SAST, committed secrets, IaC misconfiguration, and container images. Returns a normalized summary plus paths to the full findings.",
		parameters: z.object({
			repo: z.string().optional().describe("Repo or directory to scan (default: current working directory)"),
			phases: z.string().optional().describe("Comma list of deps,sast,secrets,iac,image (default: all five)"),
			images: z.array(z.string()).optional().describe("Container images to scan; discovery handles this automatically when omitted"),
			skip: z.array(z.string()).optional().describe("Path prefixes to exclude; also substring-matched against image refs"),
			failOn: z.string().optional().describe("CRITICAL|HIGH|MEDIUM|LOW — nonzero exit when a surviving finding is at or above this"),
		}),
		async execute(_id, params, signal, onUpdate, ctx) {
			if (signal?.aborted) return { content: [{ type: "text", text: "Cancelled" }] };
			const argv: string[] = [];
			if (params.repo) argv.push("--repo", params.repo);
			if (params.phases) argv.push("--phases", params.phases);
			for (const img of params.images ?? []) argv.push("--image", img);
			for (const s of params.skip ?? []) argv.push("--skip", s);
			if (params.failOn) argv.push("--fail-on", params.failOn);

			const started = Date.now();
			const cwd = params.repo ?? ctx?.cwd ?? process.cwd();
			const run = startScan(
				argv,
				cwd,
				(ev) => {
					if (ev.ev === "done") onUpdate?.({ content: [{ type: "text", text: `${String(ev.tool)}: ${Number(ev.count ?? 0)} findings in ${Number(ev.seconds ?? 0)}s` }] });
				},
				() => {},
			);
			signal?.addEventListener("abort", run.cancel, { once: true });
			const res = await run.done;
			const out = res.stdout.trim().split("\n").pop()?.trim() ?? "";
			const scan = out ? loadScan(out) : undefined;
			if (!scan) return { content: [{ type: "text", text: `Scan failed (exit ${res.code}):\n${res.stderr.trim().slice(-1500)}` }] };

			// Plain text for the model: colour is noise in a tool result.
			const text = digestLines(scan, 160, true, Date.now() - started)
				.join("\n")
				.replace(ANSI_RE, "");
			return {
				content: [{ type: "text", text }],
				details: { out: scan.out, total: scan.summary.total, bySeverity: scan.summary.by_severity, fixPlan: scan.summary.fix_plan },
			};
		},
	});
}
