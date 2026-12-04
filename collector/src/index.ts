// hyrts collector: stores go-hyrts run statistics in D1 and serves a dashboard.
//
//   POST /v1/events   NDJSON events, bearer ingest token (bypasses Access)
//   GET  /healthz     liveness, no auth
//   GET  /            dashboard          \
//   GET  /api/view    aggregated metrics  > Cloudflare Access, JWT verified here
//   GET  /ui/*        dashboard assets   /
import { accessUser } from "./access";
import { authenticate, ingest, problem } from "./ingest";
import { combineSpeedup, daily, fallbackReasons, grade, overall, summarize, type EventRow, type Summary } from "./metrics";
import html from "./ui/index.html";
import css from "./ui/style.css";
import js from "./ui/app.ui.js";

const SECURITY_HEADERS = {
	"Content-Security-Policy":
		"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"Cache-Control": "no-store",
};

function asset(body: string, type: string): Response {
	return new Response(body, { headers: { ...SECURITY_HEADERS, "Content-Type": type } });
}

export default {
	async fetch(req, env): Promise<Response> {
		const url = new URL(req.url);
		const route = `${req.method} ${url.pathname}`;
		try {
			if (url.pathname === "/v1/events") {
				if (req.method !== "POST") return problem(405, "use POST");
				const token = await authenticate(req, env.DB);
				if (!token) return problem(401, "missing, unknown or revoked token");
				return await ingest(req, env.DB, token);
			}
			if (route === "GET /healthz") return new Response("ok\n");

			if (req.method !== "GET") return problem(405, "method not allowed");
			const user = await accessUser(req, env);
			if (!user) return problem(403, "Cloudflare Access login required");
			switch (url.pathname) {
				case "/":
					return asset(html, "text/html; charset=utf-8");
				case "/ui/style.css":
					return asset(css, "text/css; charset=utf-8");
				case "/ui/app.js":
					return asset(js, "text/javascript; charset=utf-8");
				case "/api/view":
					return Response.json(await view(env.DB, url.searchParams, user), { headers: SECURITY_HEADERS });
			}
			return problem(404, "not found");
		} catch (err) {
			console.error(JSON.stringify({ msg: "request failed", route, error: String(err) }));
			return problem(500, "internal error");
		}
	},
} satisfies ExportedHandler<Env>;

const MAX_ROWS = 50_000;

const ROW_COLUMNS =
	"time, kind, project, branch, default_branch, commit_sha, source, host, tests_total, tests_selected, packages, changed_files, " +
	"all_run, all_kind, all_reason, db_age_sec, est_full_sec, est_selected_sec, select_sec, test_sec, update_sec, " +
	"exit_code, missed, outcome_changed";

type Row = EventRow & { default_branch: string | null };

function param(p: URLSearchParams, k: string, max = 200): string {
	const v = (p.get(k) ?? "").trim();
	return v.length <= max ? v : "";
}

function clampInt(v: string | null, min: number, max: number, def: number): number {
	const n = Number(v);
	return Number.isInteger(n) && n >= min && n <= max ? n : def;
}

// view answers the dashboard for one slice: every project, one project, or
// one branch of a project, over the last `days` days.
export async function view(db: D1Database, p: URLSearchParams, user: string, now = Date.now()) {
	const days = clampInt(p.get("days"), 1, 365, 30);
	const tz = clampInt(p.get("tz"), -840, 840, 0); // minutes east of UTC
	const project = param(p, "project");
	const branch = project ? param(p, "branch") : "";
	const source = ["ci", "local"].includes(p.get("source") ?? "") ? p.get("source")! : "";
	const since = now - days * 86_400_000;

	let where = "time >= ?1";
	const args: (string | number)[] = [since];
	if (project) {
		args.push(project);
		where += ` AND project = ?${args.length}`;
	}
	if (branch) {
		args.push(branch);
		where += ` AND branch = ?${args.length}`;
	}
	if (source) {
		args.push(source);
		where += ` AND source = ?${args.length}`;
	}
	const [rowsRes, projectsRes, branchesRes] = await db.batch<Record<string, unknown>>([
		db.prepare(`SELECT ${ROW_COLUMNS} FROM events WHERE ${where} ORDER BY time LIMIT ${MAX_ROWS + 1}`).bind(...args),
		db.prepare("SELECT project, max(time) AS last FROM events WHERE time >= ?1 GROUP BY project ORDER BY project").bind(since),
		db.prepare("SELECT DISTINCT branch FROM events WHERE time >= ?1 AND project = ?2 AND branch IS NOT NULL ORDER BY branch").bind(since, project),
	]);
	const rows = rowsRes.results as unknown as Row[];
	const truncated = rows.length > MAX_ROWS;
	if (truncated) rows.pop();

	const level = branch ? "branch" : project ? "project" : "all";
	const groupBy = (key: (r: Row) => string | null) => {
		const m = new Map<string, Row[]>();
		for (const r of rows) {
			const k = key(r);
			if (k === null) continue;
			if (!m.has(k)) m.set(k, []);
			m.get(k)!.push(r);
		}
		return m;
	};
	const summary = summarize(project || "*", branch || null, rows);
	let perProject: Summary[] = [];
	if (level === "all") {
		perProject = [...groupBy((r) => r.project)].map(([name, rs]) => summarize(name, null, rs));
		summary.speedup = combineSpeedup(perProject);
		summary.full_wall_sec = summary.run_wall_sec = 0; // per project only
	}
	const grades = grade(summary);
	if (level === "all") grades.find((g) => g.key === "speedup")!.note = "trung bình theo dự án, trọng số là số lần chạy";
	const out: Record<string, unknown> = {
		user,
		filters: { days, project, branch, source, tz },
		level,
		truncated,
		summary,
		grades,
		overall: overall(grades),
		daily: daily(rows, since, now, tz),
		reasons: fallbackReasons(rows),
		options: {
			projects: projectsRes.results.map((r) => r.project as string),
			branches: branchesRes.results.map((r) => r.branch as string),
		},
	};

	if (level === "all") {
		out.projects = perProject.map((s) => ({ ...s, overall: overall(grade(s)) }));
	} else if (level === "project") {
		const defaults = new Set(rows.map((r) => r.default_branch).filter(Boolean));
		out.branches = [...groupBy((r) => r.branch)].map(([name, rs]) => {
			const s = summarize(project, name, rs);
			return { ...s, overall: overall(grade(s)), is_default: defaults.has(name) };
		});
	}
	if (level !== "all") {
		out.runs = rows
			.filter((r) => r.kind === "run" || r.kind === "verify")
			.slice(-100)
			.reverse()
			.map((r) => ({
				time: r.time, kind: r.kind, branch: r.branch, commit: r.commit_sha?.slice(0, 8) ?? null,
				source: r.source, host: r.host, tests_total: r.tests_total, tests_selected: r.tests_selected,
				packages: r.packages, changed_files: r.changed_files, all: r.all_run === 1, all_kind: r.all_kind,
				all_reason: r.all_reason, select_sec: r.select_sec, test_sec: r.test_sec, update_sec: r.update_sec,
				saved_sec: r.all_run ? 0 : Math.max(0, r.est_full_sec - r.est_selected_sec), exit: r.exit_code,
				missed: r.missed, db_age_sec: r.db_age_sec,
			}));
	}
	return out;
}
