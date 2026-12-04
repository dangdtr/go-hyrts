// Fills a local collector (wrangler dev) with 45 days of plausible events,
// to look at the dashboard. Usage: node scripts/seed-local.mjs <url> <token>
const [url, token] = process.argv.slice(2);
if (!url || !token) throw new Error("usage: node scripts/seed-local.mjs <url> <token>");

let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const hex = (n) => [...Array(n)].map(() => Math.floor(rnd() * 16).toString(16)).join("");

const projects = [
	{ project: "gitlab.com/platform-core-ops/shield", total: 1180, full: 228, branches: ["main", "008-spa", "fix/run4-remaining", "ci/hyrts-main"] },
	{ project: "github.com/dangdtr/go-hyrts", total: 42, full: 14, branches: ["main", "stats"] },
	{ project: "gitlab.com/dangdt/pointer", total: 310, full: 61, branches: ["main"] },
];
const reasons = [["go_mod", "go.sum changed"], ["go_version", "Go version changed (go1.27.3 -> go1.27.4)"], ["build_tags", 'build tags changed ("" -> "e2e")']];
const events = [];
const now = Date.now();
for (const p of projects) {
	for (let d = 45; d >= 0; d--) {
		const runs = Math.floor(rnd() * (p.project.includes("shield") ? 14 : 5));
		for (let i = 0; i < runs; i++) {
			const t = now - d * 86400e3 - rnd() * 86400e3;
			const branch = p.branches[Math.floor(rnd() ** 2 * p.branches.length)];
			const ci = branch === "main" && rnd() < 0.3;
			const all = rnd() < 0.06;
			const ratio = all ? 1 : Math.min(1, rnd() ** 3 * 0.6);
			const sel = Math.round(p.total * ratio);
			const testSec = all ? p.full * (0.9 + rnd() * 0.2) : Math.max(0.8, p.full * ratio * (0.5 + rnd() * 0.6) + 1.5);
			const r = reasons[Math.floor(rnd() * reasons.length)];
			events.push({
				v: 1, id: crypto.randomUUID().replaceAll("-", ""), time: new Date(t).toISOString(), kind: "run", project: p.project, repo: p.project,
				branch, default_branch: "main", commit: hex(40), source: ci ? "ci" : "local", host: ci ? "shield-mac" : "dangdt-mbp",
				hyrts: "v1.4.0", go: "go1.27.4", tests_total: p.total, tests_selected: sel, packages: Math.max(1, Math.round(sel / 25)),
				changed_files: 1 + Math.floor(rnd() * 8), all, all_kind: all ? r[0] : undefined, all_reason: all ? r[1] : undefined,
				est_full_sec: p.full * 1.8, est_selected_sec: p.full * 1.8 * ratio, select_sec: 0.3 + rnd() * 0.6, test_sec: testSec,
				update_sec: rnd() < 0.3 ? testSec * 0.8 : 0, wall_sec: testSec + 1, exit: rnd() < 0.08 ? 1 : 0, missed: 0,
			});
		}
		if (d % 9 === 0 && p.project.includes("shield")) {
			events.push({ v: 1, id: crypto.randomUUID().replaceAll("-", ""), time: new Date(now - d * 86400e3).toISOString(), kind: "verify", project: p.project,
				branch: "main", default_branch: "main", source: "ci", tests_total: p.total, tests_selected: 40, test_sec: p.full,
				missed: 0, pass: p.total, outcome_changed: 0, exit: 0 });
		}
	}
}
for (let i = 0; i < events.length; i += 500) {
	const body = events.slice(i, i + 500).map((e) => JSON.stringify(e)).join("\n") + "\n";
	const res = await fetch(`${url.replace(/\/$/, "")}/v1/events`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body });
	console.log(res.status, await res.text());
}
