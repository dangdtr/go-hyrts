// Aggregation of hyrts events. The definitions match internal/stats/summary.go
// in the Go module; README.md explains each metric and its thresholds.

export interface EventRow {
	time: number; // unix ms
	kind: string;
	project: string;
	branch: string | null;
	commit_sha: string | null;
	source: string;
	host: string | null;
	tests_total: number;
	tests_selected: number;
	packages: number;
	changed_files: number;
	all_run: number;
	all_kind: string | null;
	all_reason: string | null;
	db_age_sec: number;
	est_full_sec: number;
	est_selected_sec: number;
	select_sec: number;
	test_sec: number;
	update_sec: number;
	exit_code: number;
	missed: number;
	outcome_changed: number;
}

export interface Summary {
	project: string;
	branch: string | null; // null: every branch
	runs: number;
	ci_runs: number;
	all_runs: number;
	noop_runs: number;
	fail_runs: number;
	collects: number;
	verifies: number;
	missed: number;
	miss_runs: number;
	median_selected_ratio: number;
	saved_sec: number;
	spent_sec: number;
	overhead_ratio: number;
	full_wall_sec: number;
	run_wall_sec: number;
	speedup: number;
	last_time: number;
}

export function median(xs: number[]): number {
	if (xs.length === 0) return 0;
	const ys = [...xs].sort((a, b) => a - b);
	const m = Math.floor(ys.length / 2);
	return ys.length % 2 === 1 ? ys[m] : (ys[m - 1] + ys[m]) / 2;
}

export function summarize(project: string, branch: string | null, rows: EventRow[]): Summary {
	const s: Summary = {
		project, branch, runs: 0, ci_runs: 0, all_runs: 0, noop_runs: 0, fail_runs: 0, collects: 0,
		verifies: 0, missed: 0, miss_runs: 0, median_selected_ratio: 0, saved_sec: 0, spent_sec: 0,
		overhead_ratio: 0, full_wall_sec: 0, run_wall_sec: 0, speedup: 0, last_time: 0,
	};
	const ratios: number[] = [];
	const fullWalls: number[] = [];
	const runWalls: number[] = [];
	let overhead = 0;
	for (const e of rows) {
		s.last_time = Math.max(s.last_time, e.time);
		switch (e.kind) {
			case "collect":
				s.collects++;
				break;
			case "verify":
				s.verifies++;
				s.missed += e.missed;
				if (e.missed > 0) s.miss_runs++;
				fullWalls.push(e.test_sec);
				break;
			case "run": {
				s.runs++;
				if (e.source === "ci") s.ci_runs++;
				if (e.exit_code !== 0) s.fail_runs++;
				s.spent_sec += e.select_sec + e.test_sec + e.update_sec;
				overhead += e.select_sec + e.update_sec;
				if (e.all_run) {
					s.all_runs++;
					fullWalls.push(e.test_sec);
				} else {
					if (e.tests_selected === 0) s.noop_runs++;
					if (e.tests_total > 0) ratios.push(e.tests_selected / e.tests_total);
					s.saved_sec += Math.max(0, e.est_full_sec - e.est_selected_sec);
					runWalls.push(e.select_sec + e.test_sec);
				}
				break;
			}
		}
	}
	s.median_selected_ratio = median(ratios);
	if (s.spent_sec > 0) s.overhead_ratio = overhead / s.spent_sec;
	s.full_wall_sec = median(fullWalls);
	s.run_wall_sec = median(runWalls);
	if (s.full_wall_sec > 0 && s.run_wall_sec > 0) s.speedup = s.full_wall_sec / s.run_wall_sec;
	return s;
}

// ---- Health: each dimension graded good / warning / serious / critical / none.

export type Level = "good" | "warning" | "serious" | "critical" | "none";

export interface Grade {
	key: string;
	level: Level;
	value: string;
	note: string;
}

// Thresholds, also listed in README.md.
export const thresholds = {
	selected: { good: 0.25, warning: 0.5 }, // median share of tests selected
	fallback: { good: 0.1, warning: 0.3 }, // share of runs that ran everything
	overhead: { good: 0.25, warning: 0.5 }, // selection + re-collection / time spent
	speedup: { good: 3, warning: 1.5 }, // full suite / selective run
	minRuns: 5, // below this, efficiency grades say "none": not enough data
};

const pct = (x: number) => `${Math.round(x * 100)}%`;

function band(x: number, t: { good: number; warning: number }, lowerIsBetter: boolean): Level {
	if (lowerIsBetter) return x <= t.good ? "good" : x <= t.warning ? "warning" : "serious";
	return x >= t.good ? "good" : x >= t.warning ? "warning" : "serious";
}

export function grade(s: Summary): Grade[] {
	const enough = s.runs >= thresholds.minRuns;
	const selective = s.runs - s.all_runs;
	const g: Grade[] = [];
	g.push({
		key: "selected",
		level: enough && selective > 0 ? band(s.median_selected_ratio, thresholds.selected, true) : "none",
		value: selective > 0 ? pct(s.median_selected_ratio) : "–",
		note: "trung vị tỷ lệ test được chọn mỗi lần chạy",
	});
	g.push({
		key: "fallback",
		level: enough ? band(s.all_runs / s.runs, thresholds.fallback, true) : "none",
		value: s.runs > 0 ? pct(s.all_runs / s.runs) : "–",
		note: "tỷ lệ lần phải chạy toàn bộ",
	});
	g.push({
		key: "overhead",
		level: enough ? band(s.overhead_ratio, thresholds.overhead, true) : "none",
		value: s.runs > 0 ? pct(s.overhead_ratio) : "–",
		note: "thời gian chọn test và cập nhật phụ thuộc trên tổng thời gian chạy",
	});
	g.push({
		key: "speedup",
		level: s.speedup > 0 && enough ? band(s.speedup, thresholds.speedup, false) : "none",
		value: s.speedup > 0 ? `${s.speedup.toFixed(1).replace(".", ",")}×` : "–",
		note: s.full_wall_sec > 0 ? "go test toàn bộ / lần chạy chọn lọc (trung vị)" : "cần một lần verify hoặc chạy toàn bộ để có mốc",
	});
	g.push({
		key: "safety",
		level: s.verifies === 0 ? "warning" : s.missed > 0 ? "critical" : "good",
		value: s.verifies === 0 ? "chưa kiểm" : `${s.missed} bỏ sót`,
		note: `test đổi kết quả mà không được chọn, qua ${s.verifies} lần hyrts verify`,
	});
	return g;
}

// combineSpeedup averages the speedup of several projects, weighted by their
// runs. Dividing one project's full-suite time by another's selective runs
// means nothing, so a multi-project summary must not compute its own.
export function combineSpeedup(parts: Summary[]): number {
	let w = 0;
	let sum = 0;
	for (const p of parts) {
		if (p.speedup > 0) {
			w += p.runs;
			sum += p.speedup * p.runs;
		}
	}
	return w > 0 ? sum / w : 0;
}

const order: Level[] = ["none", "good", "warning", "serious", "critical"];

export function overall(g: Grade[]): Level {
	let worst: Level = "none";
	for (const x of g) if (order.indexOf(x.level) > order.indexOf(worst)) worst = x.level;
	return worst;
}

// ---- Series for charts.

export interface Day {
	day: string; // YYYY-MM-DD in the viewer's time zone
	runs: number;
	saved_sec: number;
	median_selected_ratio: number | null;
	all_runs: number;
}

// daily buckets run events by day, `offsetMin` minutes east of UTC, with an
// entry for every day of the window so gaps show as zero.
export function daily(rows: EventRow[], since: number, until: number, offsetMin: number): Day[] {
	const dayOf = (t: number) => new Date(t + offsetMin * 60_000).toISOString().slice(0, 10);
	const buckets = new Map<string, { runs: number; saved: number; ratios: number[]; all: number }>();
	for (let t = since; dayOf(t) <= dayOf(until); t += 86_400_000) {
		buckets.set(dayOf(t), { runs: 0, saved: 0, ratios: [], all: 0 });
	}
	for (const e of rows) {
		if (e.kind !== "run") continue;
		const b = buckets.get(dayOf(e.time));
		if (!b) continue;
		b.runs++;
		if (e.all_run) {
			b.all++;
			continue;
		}
		b.saved += Math.max(0, e.est_full_sec - e.est_selected_sec);
		if (e.tests_total > 0) b.ratios.push(e.tests_selected / e.tests_total);
	}
	return [...buckets].map(([day, b]) => ({
		day, runs: b.runs, saved_sec: b.saved, all_runs: b.all,
		median_selected_ratio: b.ratios.length ? median(b.ratios) : null,
	}));
}

export function fallbackReasons(rows: EventRow[]): { kind: string; runs: number }[] {
	const m = new Map<string, number>();
	for (const e of rows) {
		if (e.kind === "run" && e.all_run) {
			const k = e.all_kind || "other";
			m.set(k, (m.get(k) ?? 0) + 1);
		}
	}
	return [...m].map(([kind, runs]) => ({ kind, runs })).sort((a, b) => b.runs - a.runs);
}
