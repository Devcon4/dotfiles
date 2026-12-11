import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";

type ToolCallEvent = { toolName: string; input?: Record<string, unknown> };
type GuardResult =
	| { block: true; reason: string }
	| { input: Record<string, unknown> }
	| undefined;
type Host = {
	on(
		event: "tool_call",
		fn: (event: ToolCallEvent) => Promise<GuardResult>,
	): void;
};

/**
 * Blocks agent access to cluster-admin credentials and cluster write operations.
 * Agents get readonly ~/.kube/config (context strix-readonly) and nothing else.
 *
 * Enforcement is four layers:
 *  1. deny: admin-credential references anywhere; mutating kubectl/helm/flux
 *     verbs and talosctl on command surfaces.
 *  2. local-cluster exemption: a mutating verb is allowed when the command
 *     provably targets a loopback API server (kind/k3d/minikube). See
 *     targetsLocalCluster -- it is a positive allowlist and fails closed.
 *  3. kubeconfig-writer pin: tools that WRITE a kubeconfig must name a
 *     non-protected target, so they cannot merge a cluster into ~/.kube/config.
 *  4. rewrite: bash/hub-start invocations get KUBECONFIG forced to the readonly
 *     config unless the call pins it, because agent shells inherit the
 *     interactive zsh environment where KUBECONFIG points at the admin config.
 *
 * Dev escape hatch: run the command yourself, or remove/rename this file.
 */

// Checked against the full JSON-stringified input of EVERY tool call:
// credentials must not be used, read, copied, or referenced anywhere.
//
// Note this also prevents an agent editing THIS file, because the file quotes
// the pattern. That is deliberate: an agent that can rewrite its own guard does
// not have one. Change it by hand.
const CRED_PATTERNS: { re: RegExp; why: string }[] = [
	{
		re: /strix-admin/i,
		why: "references the admin kubeconfig (~/.kube/strix-admin.yml)",
	},
	{
		re: /(?:\/mnt\/c|C:)[\\/]+Users[\\/]+[^\\/"']+[\\/]+\.kube[\\/]+config/i,
		why: "the Windows-side kubeconfig (Headlamp's) is cluster-admin",
	},
];

// Checked only against command-bearing fields (bash.command, eval.code,
// hub.application+args) so repo file edits mentioning these words stay legal.
//
// `local` marks a pattern eligible for the loopback exemption. Patterns without
// it are never exempt, at any target:
//   - talosctl carries os:admin and can reset nodes; there is no safe use.
//   - `flux bootstrap` writes to a git repository, not just to a cluster, so
//     "the cluster is disposable" does not make it safe.
const CMD_PATTERNS: { re: RegExp; why: string; local?: true }[] = [
	{
		re: /\btalosctl\b/i,
		why: "talosctl is off-limits for agents — the talosconfig is os:admin and mistakes are cluster-fatal",
	},
	{
		re: /\bflux(?:\.exe)?\b[^\n;|&]*\sbootstrap\b/i,
		why: "flux bootstrap writes to the GitOps repository, not just a cluster",
	},
	{
		re: /\bkubectl(?:\.exe)?\b[^\n;|&]*\s(apply|create|delete|patch|replace|edit|scale|autoscale|rollout|drain|cordon|uncordon|taint|label|annotate|set|exec|cp|attach|debug|expose|run)\b/i,
		why: "mutating kubectl verbs are dev-only",
		local: true,
	},
	{
		re: /\bhelm(?:\.exe)?\b[^\n;|&]*\s(install|upgrade|uninstall|delete|rollback)\b/i,
		why: "mutating helm operations are dev-only",
		local: true,
	},
	{
		re: /\bflux(?:\.exe)?\b[^\n;|&]*\s(reconcile|suspend|resume|create|delete|install|uninstall|push)\b/i,
		why: "mutating flux operations are dev-only",
		local: true,
	},
];

// Kube CLIs whose invocations must run against the readonly kubeconfig.
const KUBE_CLI = /\b(?:kubectl|helm|flux|k9s)(?:\.exe)?\b/i;
const RO_KUBECONFIG = `${process.env.HOME}/.kube/config`;

// ---------------------------------------------------------------------------
// Local-cluster exemption
// ---------------------------------------------------------------------------

/**
 * A loopback API server is the discriminator -- not the context name, not the
 * file path. Naming is convention and can be wrong by accident; a routable
 * address cannot be reached over 127.0.0.1. For reference the real cluster is
 * https://10.6.109.11:6443 and kind is always https://127.0.0.1:<port>.
 *
 * Even a loopback address forwarded to something remote still authenticates
 * with whatever credentials the kubeconfig carries, so server-side RBAC remains
 * the backstop; this layer exists to stop accidents, not a determined attacker.
 */
const LOOPBACK_SERVER =
	/^https?:\/\/(?:127(?:\.\d{1,3}){3}|localhost|\[::1\]|::1)(?::\d+)?\/?$/i;

/** `server:` values in a kubeconfig, quoted or bare. */
const SERVER_LINE = /^\s*server:\s*["']?(\S+?)["']?\s*$/gim;

/**
 * Flags that escape the kubeconfig entirely, so the file's contents stop being
 * evidence of anything. Tested per kube segment rather than across the whole
 * command line, otherwise an unrelated `curl -s ...` in the same pipeline would
 * forfeit the exemption.
 */
const ESCAPE_FLAGS =
	/(?:^|\s)--(?:server|token|as|as-group|as-uid|username|password|client-certificate|client-key|certificate-authority|insecure-skip-tls-verify)\b|(?:^|\s)-s(?:=|\s)/i;

/**
 * Tools that WRITE a kubeconfig. `kind`/`k3d`/`minikube` must be the command
 * word (followed by whitespace) so that a context named `kind-foo` passed to an
 * unrelated kubectl call does not trip this.
 */
const KUBECONFIG_WRITERS =
	/(?:^|[\s;|&(])(?:kind|k3d)\s+[^\n;|&]*\bcluster\b|(?:^|[\s;|&(])kind\s+[^\n;|&]*\bexport\s+kubeconfig\b|(?:^|[\s;|&(])minikube\s+[^\n;|&]*\bstart\b/i;

const PIN_RES = [
	/\bKUBECONFIG=(?:"([^"]+)"|'([^']+)'|(\S+))/g,
	/--kubeconfig(?:[=\s]+)(?:"([^"]+)"|'([^']+)'|(\S+))/g,
];

/**
 * Every kubeconfig the call could resolve to, or null when it pins nothing.
 * `includeEnv` is false for the writer rule: env is precisely what this guard
 * injects, so honouring it there would defeat the point.
 */
function pinnedKubeconfigs(
	event: ToolCallEvent,
	surface: string,
	includeEnv = true,
): string[] | null {
	const input = event.input ?? {};
	const env = envOf(input);
	const found: string[] = [];

	if (includeEnv) {
		const fromEnv = env.KUBECONFIG;
		if (typeof fromEnv === "string" && fromEnv.trim()) found.push(fromEnv);
	}
	for (const re of PIN_RES) {
		for (const m of surface.matchAll(re)) {
			const v = m[1] ?? m[2] ?? m[3];
			if (v) found.push(v);
		}
	}
	if (found.length === 0) return null;

	const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
	const paths: string[] = [];
	for (const entry of found) {
		// KUBECONFIG is a colon-separated list; one remote entry taints it.
		for (const part of entry.split(":")) {
			const raw = part.trim();
			if (!raw) continue;
			// Unexpanded shell/make interpolation is not evidence -- fail closed.
			if (/[$`]|\$\{|\)/.test(raw)) return null;
			// Shells expand ~ before the tool sees it, so the guard must too, or
			// `--kubeconfig ~/.kube/config` reads as a relative path and compares
			// unequal to the protected config.
			const p =
				raw === "~" || raw.startsWith("~/")
					? join(homedir(), raw.slice(1))
					: raw;
			paths.push(isAbsolute(p) ? p : resolvePath(cwd, p));
		}
	}
	return paths.length > 0 ? paths : null;
}

/**
 * True only when the file exists, declares at least one cluster, and EVERY
 * declared server is loopback. Checking all of them rather than resolving the
 * selected context needs no YAML parsing, and a file that merges a local
 * cluster with a remote one is rejected rather than reasoned about.
 */
function kubeconfigIsLoopbackOnly(path: string): boolean {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return false; // missing or unreadable -> no evidence -> fail closed
	}
	const servers = [...text.matchAll(SERVER_LINE)].map((m) => m[1]);
	if (servers.length === 0) return false;
	return servers.every((s) => LOOPBACK_SERVER.test(s));
}

/**
 * Grant the exemption only on positive proof that every cluster the command can
 * reach is loopback. Any ambiguity -- nothing pinned, unresolved variable,
 * missing file, credential flag on the kube segment -- denies.
 */
function targetsLocalCluster(event: ToolCallEvent, surface: string): boolean {
	// Segment the pipeline so flags are judged against the kube call that
	// carries them: an unrelated `curl -s ...` alongside must not count.
	const segments = surface.split(/[;|&\n]+/).filter((s) => KUBE_CLI.test(s));
	if (segments.length === 0) return false;
	if (segments.some((s) => ESCAPE_FLAGS.test(s))) return false;
	const paths = pinnedKubeconfigs(event, surface);
	if (paths === null) return false;
	return paths.every(kubeconfigIsLoopbackOnly);
}

/**
 * Cluster-creation tools must not be able to write the protected kubeconfig.
 * Without this, blanket readonly injection (layer 4) turns a bare
 * `kind create cluster` into a merge into ~/.kube/config -- and before that
 * injection existed, into a merge into the admin config.
 */
function writerPinsOk(event: ToolCallEvent, surface: string): boolean {
	if (!KUBECONFIG_WRITERS.test(surface)) return true;
	const paths = pinnedKubeconfigs(event, surface, false);
	if (paths === null) return false;
	const ro = resolvePath(RO_KUBECONFIG);
	return paths.every((p) => resolvePath(p) !== ro);
}

// ---------------------------------------------------------------------------

/**
 * `input.env` as a plain object. Agents sometimes send it JSON-encoded as a
 * string; `"KUBECONFIG" in env` then throws and the harness spreads the string
 * into per-character keys. Parse that shape; anything else is treated as empty.
 */
function envOf(input: Record<string, unknown>): Record<string, unknown> {
	let env = input.env;
	if (typeof env === "string") {
		try {
			env = JSON.parse(env);
		} catch {
			env = undefined;
		}
	}
	return env !== null && typeof env === "object" && !Array.isArray(env)
		? (env as Record<string, unknown>)
		: {};
}

/**
 * Inject the readonly kubeconfig unless `pinned`. When `env` was normalized
 * from a non-object, the rewritten input carries the object form even if
 * nothing is injected, so the tool never sees the malformed original.
 */
function pinEnv(
	input: Record<string, unknown>,
	env: Record<string, unknown>,
	pinned: boolean,
): GuardResult {
	if (!pinned) {
		return { input: { ...input, env: { ...env, KUBECONFIG: RO_KUBECONFIG } } };
	}
	if (input.env !== undefined && input.env !== env) return { input: { ...input, env } };
	return undefined;
}

function commandSurfaces(event: ToolCallEvent): string[] {
	const input = event.input ?? {};
	switch (event.toolName) {
		case "bash":
			return [String(input.command ?? "")];
		case "eval":
			return [String(input.code ?? "")];
		case "hub":
			return [
				[
					input.application,
					...(Array.isArray(input.args) ? input.args : []),
					input.text,
				]
					.filter(Boolean)
					.join(" "),
			];
		default:
			return [];
	}
}

/**
 * Force the readonly kubeconfig unless the call already pins KUBECONFIG itself.
 *
 * For bash this deliberately applies to EVERY command, not only ones that name
 * a kube CLI. Indirection (`make test-e2e`, `./script.sh`, an npm script) hides
 * the CLI from the guard's view while still inheriting the interactive shell's
 * admin KUBECONFIG. Defaulting the whole shell to readonly closes that, and
 * nothing outside the kube toolchain reads the variable.
 */
function forceReadonly(event: ToolCallEvent): GuardResult {
	const input = event.input ?? {};
	if (event.toolName === "bash") {
		const cmd = String(input.command ?? "");
		const env = envOf(input);
		// `--kubeconfig` counts as a pin too. The flag outranks the environment
		// in both kubectl and kind, so injecting on top of it would be inert
		// noise that misleads anyone reading the resolved call.
		const pinned = "KUBECONFIG" in env || /\bKUBECONFIG=|--kubeconfig[=\s]/.test(cmd);
		return pinEnv(input, env, pinned);
	}
	if (event.toolName === "hub" && input.op === "start") {
		const argv = [
			input.application,
			...(Array.isArray(input.args) ? input.args : []),
		]
			.filter(Boolean)
			.join(" ");
		const env = envOf(input);
		if (KUBE_CLI.test(argv)) return pinEnv(input, env, "KUBECONFIG" in env);
	}
	return undefined;
}

export default function kubeAdminGuard(pi: Host): void {
	pi.on("tool_call", async (event) => {
		const deny = (why: string, hint?: string): GuardResult => ({
			block: true,
			reason:
				`kube-admin-guard: blocked — ${why}. ` +
				(hint ??
					"Agents may only use the readonly ~/.kube/config (context strix-readonly) for read operations. " +
						"Mutating commands are allowed against a loopback cluster (kind/k3d/minikube) when the call pins " +
						"KUBECONFIG or --kubeconfig to a kubeconfig whose every server is 127.0.0.1. " +
						"Otherwise print the exact command for the dev to run."),
		});

		const raw = JSON.stringify(event.input ?? {});
		for (const { re, why } of CRED_PATTERNS) {
			if (re.test(raw)) return deny(why);
		}

		for (const surface of commandSurfaces(event)) {
			if (!writerPinsOk(event, surface)) {
				return deny(
					"a cluster-creation tool would write the protected kubeconfig",
					"Pass --kubeconfig with a dedicated path, e.g. " +
						"`kind create cluster --kubeconfig /tmp/kind.kubeconfig`.",
				);
			}
			// Resolved lazily and at most once per surface: it touches the disk.
			let local: boolean | undefined;
			for (const { re, why, local: exempt } of CMD_PATTERNS) {
				if (!re.test(surface)) continue;
				if (!exempt) return deny(why);
				local ??= targetsLocalCluster(event, surface);
				if (!local) return deny(why);
			}
		}

		// eval kernels inherit the launch env and can't have it rewritten per
		// call -- route kube CLIs through bash, where readonly is injected.
		if (
			event.toolName === "eval" &&
			KUBE_CLI.test(String((event.input ?? {}).code ?? ""))
		) {
			return deny(
				"kube CLIs in eval run with the inherited (admin) environment; use the bash tool instead — it gets the readonly kubeconfig injected",
			);
		}

		return forceReadonly(event);
	});
}
