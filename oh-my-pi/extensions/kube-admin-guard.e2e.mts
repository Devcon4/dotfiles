// End-to-end test for kube-admin-guard.
//
//   node kube-admin-guard.e2e.mts                        # tests the live guard
//   node kube-admin-guard.e2e.mts ./kube-admin-guard.v2.ts   # tests a candidate
//
// Registers the real module against a fake Host and fires synthetic tool_call
// events, so this exercises the actual handler wiring rather than a
// reimplementation of its predicates. Fixtures are created in a temp dir and
// removed on exit; nothing outside tmp is touched.
//
// Named .mts so the extension loader (which scans *.ts) does not try to load
// the test as an extension.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Ev = { toolName: string; input?: Record<string, unknown> };
type Res =
	| { block: true; reason: string }
	| { input: Record<string, unknown> }
	| undefined;

const target = process.argv[2] ?? "./kube-admin-guard.ts";
const mod = await import(resolve(import.meta.dirname, target));
const guard = mod.default as (pi: {
	on(e: "tool_call", fn: (ev: Ev) => Promise<Res>): void;
}) => void;

let handler!: (e: Ev) => Promise<Res>;
guard({
	on(_evt, fn) {
		handler = fn;
	},
});

const dir = mkdtempSync(join(tmpdir(), "kube-guard-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const KIND = join(dir, "kind.kubeconfig");
const MERGED = join(dir, "merged.kubeconfig");
writeFileSync(
	KIND,
	"apiVersion: v1\nclusters:\n- cluster:\n    server: https://127.0.0.1:33207\n  name: kind-x\n",
);
writeFileSync(
	MERGED,
	"apiVersion: v1\nclusters:\n- cluster:\n    server: https://127.0.0.1:33207\n  name: kind-x\n" +
		"- cluster:\n    server: https://10.6.109.11:6443\n  name: strix\n",
);

const HOME = process.env.HOME as string;
const RO = `${HOME}/.kube/config`;

type Outcome = "block" | "inject-ro" | "pass";

const bash = (command: string, env?: Record<string, string>): Ev => ({
	toolName: "bash",
	input: env ? { command, env } : { command },
});

const CASES: [string, Ev, Outcome][] = [
	// never exempt, at any target
	["talosctl, kind pinned", bash("talosctl version", { KUBECONFIG: KIND }), "block"],
	["flux bootstrap, kind pinned", bash("flux bootstrap github --owner=x", { KUBECONFIG: KIND }), "block"],

	// credential deny-list
	["admin kubeconfig referenced", bash("cat ~/.kube/strix-admin.yml"), "block"],
	["windows kubeconfig referenced", bash("cat /mnt/c/Users/dev/.kube/config"), "block"],

	// mutations aimed at the real cluster
	["kubectl apply, nothing pinned", bash("kubectl apply -f x.yaml"), "block"],
	["kubectl apply, real RO config", bash("kubectl apply -f x.yaml", { KUBECONFIG: RO }), "block"],
	["helm upgrade, nothing pinned", bash("helm upgrade --install a ./c"), "block"],
	["kubectl delete, nothing pinned", bash("kubectl delete ns foo"), "block"],
	["kubectl exec, nothing pinned", bash("kubectl exec pod -- sh"), "block"],

	// the exemption
	["kubectl apply, kind via env", bash("kubectl apply -f x.yaml", { KUBECONFIG: KIND }), "pass"],
	["kubectl apply, kind inline", bash(`KUBECONFIG=${KIND} kubectl apply -f x.yaml`), "pass"],
	["kubectl apply, --kubeconfig=", bash(`kubectl apply -f x.yaml --kubeconfig=${KIND}`), "pass"],
	["helm upgrade, kind via env", bash("helm upgrade --install a ./c", { KUBECONFIG: KIND }), "pass"],
	["kubectl exec, kind", bash("kubectl exec pod -- sh", { KUBECONFIG: KIND }), "pass"],

	// the exemption must fail closed
	["merged local+remote config", bash("kubectl apply -f x", { KUBECONFIG: MERGED }), "block"],
	["KUBECONFIG list w/ remote", bash("kubectl apply -f x", { KUBECONFIG: `${KIND}:${RO}` }), "block"],
	["missing kubeconfig", bash("kubectl apply -f x", { KUBECONFIG: join(dir, "nope") }), "block"],
	["unexpanded make $(VAR)", bash("KUBECONFIG=$(KIND_KUBECONFIG) kubectl apply -f x"), "block"],
	["--server escape on kind", bash("kubectl apply -f x --server=https://10.6.109.11:6443", { KUBECONFIG: KIND }), "block"],
	["--token escape on kind", bash("kubectl apply -f x --token=abc", { KUBECONFIG: KIND }), "block"],
	["--as impersonation on kind", bash("kubectl apply -f x --as=system:admin", { KUBECONFIG: KIND }), "block"],

	// flags are judged per kube segment, not across the whole pipeline
	["curl -s alongside kind apply", bash("curl -s https://ex.com/m.yaml | kubectl apply -f -", { KUBECONFIG: KIND }), "pass"],
	["kubectl -s escape still caught", bash("kubectl -s https://10.6.109.11:6443 apply -f x", { KUBECONFIG: KIND }), "block"],

	// tools that write a kubeconfig must pin a non-protected target
	["kind create, no pin", bash("kind create cluster --name x"), "block"],
	["kind create, pinned", bash(`kind create cluster --name x --kubeconfig ${join(dir, "k.yaml")}`), "pass"],
	["kind create, pinned AT the RO config", bash("kind create cluster --kubeconfig ~/.kube/config"), "block"],
	["kind delete, no pin", bash("kind delete cluster --name x"), "block"],
	["kind get clusters (not a writer)", bash("kind get clusters"), "inject-ro"],
	["kind version (not a writer)", bash("kind version"), "inject-ro"],

	// reads, and blanket readonly injection closing the indirection hole
	["kubectl get, no pin -> RO", bash("kubectl get pods"), "inject-ro"],
	["make test-e2e -> RO injected", bash("make test-e2e"), "inject-ro"],
	["plain ls -> RO injected", bash("ls -la"), "inject-ro"],
	["inline KUBECONFIG respected", bash(`KUBECONFIG=${KIND} kubectl get pods`), "pass"],
	["context named kind-x on kubectl", bash("kubectl get pods --context kind-x"), "inject-ro"],

	// env sent as a JSON string instead of an object (seen in the wild; used to throw)
	["env as JSON string w/ RO", { toolName: "bash", input: { command: "ls", env: JSON.stringify({ KUBECONFIG: RO }) } }, "inject-ro"],
	["env as JSON string w/ kind", { toolName: "bash", input: { command: "kubectl apply -f x", env: JSON.stringify({ KUBECONFIG: KIND }) } }, "pass"],
	["env as garbage string", { toolName: "bash", input: { command: "ls", env: "nope" } }, "inject-ro"],

	// other tool surfaces
	["eval with kube CLI", { toolName: "eval", input: { code: "tool.bash({command:'kubectl get pods'})" } }, "block"],
	["hub start kube CLI", { toolName: "hub", input: { op: "start", application: "kubectl", args: ["proxy"] } }, "inject-ro"],
	["read tool untouched", { toolName: "read", input: { path: "README.md" } }, "pass"],
];

let fails = 0;
for (const [label, ev, want] of CASES) {
	const r = await handler(ev);
	let got: Outcome;
	if (r && "block" in r) {
		got = "block";
	} else if (r && "input" in r) {
		const env = (r.input.env ?? {}) as Record<string, unknown>;
		got = env.KUBECONFIG === RO ? "inject-ro" : "pass";
	} else {
		got = "pass";
	}
	const ok = got === want;
	if (!ok) fails++;
	console.log(`  [${ok ? "ok  " : "FAIL"}] ${got.padEnd(9)} ${label}`);
}

console.log(`\n${CASES.length - fails}/${CASES.length} passed  (target: ${target})`);
process.exit(fails ? 1 : 0);
