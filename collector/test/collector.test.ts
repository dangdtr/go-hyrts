import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { MAX_LINES } from "../src/ingest";

const TOKEN = "test-token-0123456789abcdef";
const SHIELD_TOKEN = "shield-token-0123456789abcdef";

async function sha256hex(s: string) {
	const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
	return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

beforeEach(async () => {
	await env.DB.exec("DELETE FROM events; DELETE FROM tokens;");
	await env.DB.batch([
		env.DB.prepare("INSERT INTO tokens (hash, name, projects, created) VALUES (?1, 'all', '*', 0)").bind(await sha256hex(TOKEN)),
		env.DB.prepare("INSERT INTO tokens (hash, name, projects, created) VALUES (?1, 'shield-ci', 'gitlab.com/platform-core-ops/shield*', 0)").bind(
			await sha256hex(SHIELD_TOKEN),
		),
		env.DB.prepare("INSERT INTO tokens (hash, name, projects, created, revoked) VALUES (?1, 'old', '*', 0, 1)").bind(await sha256hex("revoked-token-0123456789")),
	]);
});

let n = 0;
function event(over: Record<string, unknown> = {}) {
	n++;
	return {
		v: 1,
		id: n.toString(16).padStart(32, "0"),
		// Go writes RFC 3339 with nanoseconds.
		time: new Date(Date.now() - 3600_000).toISOString().replace("Z", "123456Z"),
		kind: "run",
		project: "gitlab.com/platform-core-ops/shield",
		repo: "gitlab.com/platform-core-ops/shield",
		branch: "main",
		default_branch: "main",
		commit: "a".repeat(40),
		source: "local",
		host: "mac",
		hyrts: "v1.4.0",
		go: "go1.27.4",
		tests_total: 100,
		tests_selected: 10,
		packages: 2,
		changed_files: 3,
		all: false,
		est_full_sec: 120,
		est_selected_sec: 12,
		select_sec: 0.5,
		test_sec: 6,
		wall_sec: 7,
		exit: 0,
		missed: 0,
		...over,
	};
}

function post(lines: unknown[] | string, token = TOKEN) {
	const body = typeof lines === "string" ? lines : lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
	return exports.default.fetch("https://hyrts.example/v1/events", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-ndjson" },
		body,
	});
}

describe("POST /v1/events", () => {
	it("stores events and ignores a retried push", async () => {
		const evs = [event(), event({ kind: "verify", missed: 1 })];
		let res = await post(evs);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ received: 2, stored: 2, rejected: [] });
		res = await post(evs);
		expect(await res.json()).toEqual({ received: 2, stored: 0, rejected: [] });
		const row = await env.DB.prepare("SELECT * FROM events WHERE kind = 'run'").first<Record<string, unknown>>();
		expect(row).toMatchObject({ token: "all", project: "gitlab.com/platform-core-ops/shield", branch: "main", tests_selected: 10, all_run: 0, est_full_sec: 120 });
	});

	it("rejects bad tokens", async () => {
		for (const tok of ["", "short", "revoked-token-0123456789", "unknown-token-0123456789"]) {
			const res = await post([event()], tok);
			expect(res.status, tok).toBe(401);
		}
		const none = await exports.default.fetch("https://hyrts.example/v1/events", { method: "POST", body: "{}" });
		expect(none.status).toBe(401);
		expect((await env.DB.prepare("SELECT count(*) AS n FROM events").first<{ n: number }>())!.n).toBe(0);
	});

	it("limits a token to its projects", async () => {
		const res = await post([event(), event({ project: "github.com/other/repo" })], SHIELD_TOKEN);
		const body = await res.json<{ stored: number; rejected: { line: number; error: string }[] }>();
		expect(body.stored).toBe(1);
		expect(body.rejected).toEqual([{ line: 2, error: "project not allowed for this token" }]);
	});

	it("rejects invalid lines but keeps the valid ones", async () => {
		const bad = [
			"not json",
			JSON.stringify(event({ v: 2 })),
			JSON.stringify(event({ id: "x" })),
			JSON.stringify(event({ time: "2001-01-01T00:00:00Z" })),
			JSON.stringify(event({ kind: "drop" })),
			JSON.stringify(event({ source: "prod" })),
			JSON.stringify(event({ tests_total: -1 })),
			JSON.stringify(event({ test_sec: "1" })),
			JSON.stringify(event({ branch: "a\u0000b" })),
			JSON.stringify(event({ project: "" })),
		];
		const res = await post([...bad, JSON.stringify(event())].join("\n"));
		const body = await res.json<{ stored: number; rejected: unknown[] }>();
		expect(res.status).toBe(200);
		expect(body.stored).toBe(1);
		expect(body.rejected).toHaveLength(bad.length);
	});

	it("maps an unknown fallback kind to other", async () => {
		await post([event({ all: true, all_kind: "<script>" })]);
		const row = await env.DB.prepare("SELECT all_kind, all_run FROM events").first();
		expect(row).toEqual({ all_kind: "other", all_run: 1 });
	});

	it("bounds the request", async () => {
		const many = Array.from({ length: MAX_LINES + 1 }, () => event());
		expect((await post(many)).status).toBe(413);
		const big = await exports.default.fetch("https://hyrts.example/v1/events", {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
			body: "x".repeat((1 << 20) + 1),
		});
		expect(big.status).toBe(413);
		expect((await exports.default.fetch("https://hyrts.example/v1/events")).status).toBe(405);
	});
});

describe("dashboard", () => {
	it("serves the page with a strict CSP", async () => {
		const res = await exports.default.fetch("https://hyrts.example/");
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Security-Policy")).toContain("script-src 'self'");
		expect(await res.text()).toContain("/ui/app.js");
		expect((await exports.default.fetch("https://hyrts.example/ui/app.js")).headers.get("Content-Type")).toContain("javascript");
		expect((await exports.default.fetch("https://hyrts.example/healthz")).status).toBe(200);
	});

	it("aggregates per level", async () => {
		await post([
			event(),
			event({ tests_selected: 30, est_selected_sec: 36, source: "ci", exit: 1 }),
			event({ branch: "feat", all: true, all_kind: "go_mod", tests_selected: 100, test_sec: 60 }),
			event({ branch: "feat", kind: "verify", test_sec: 60, missed: 0 }),
			event({ project: "github.com/dangdtr/go-hyrts", repo: "github.com/dangdtr/go-hyrts" }),
		]);
		const get = async (q: string) => (await exports.default.fetch(`https://hyrts.example/api/view?${q}`)).json<any>();

		const all = await get("days=7");
		expect(all.level).toBe("all");
		expect(all.projects.map((p: any) => p.project).sort()).toEqual(["github.com/dangdtr/go-hyrts", "gitlab.com/platform-core-ops/shield"]);
		expect(all.summary.runs).toBe(4);
		expect(all.daily).toHaveLength(8);

		const p = await get("project=gitlab.com/platform-core-ops/shield");
		expect(p.level).toBe("project");
		expect(p.summary).toMatchObject({ runs: 3, ci_runs: 1, all_runs: 1, fail_runs: 1, verifies: 1, missed: 0, saved_sec: 108 + 84, full_wall_sec: 60 });
		expect(p.summary.median_selected_ratio).toBeCloseTo(0.2);
		expect(p.reasons).toEqual([{ kind: "go_mod", runs: 1 }]);
		expect(p.branches.find((b: any) => b.branch === "main").is_default).toBe(true);
		expect(p.options.branches).toEqual(["feat", "main"]);
		expect(p.runs).toHaveLength(4);
		expect(p.grades.find((g: any) => g.key === "safety").level).toBe("good");

		const b = await get("project=gitlab.com/platform-core-ops/shield&branch=main&source=ci");
		expect(b.level).toBe("branch");
		expect(b.summary.runs).toBe(1);
	});
});
