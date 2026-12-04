import { describe, expect, it } from "vitest";
import { daily, grade, overall, summarize, type EventRow } from "../src/metrics";

const base: EventRow = {
	time: Date.UTC(2026, 11, 3, 12), kind: "run", project: "p", branch: "main", commit_sha: null, source: "local", host: null,
	tests_total: 100, tests_selected: 10, packages: 1, changed_files: 1, all_run: 0, all_kind: null, all_reason: null,
	db_age_sec: 0, est_full_sec: 50, est_selected_sec: 5, select_sec: 1, test_sec: 4, update_sec: 5, exit_code: 0, missed: 0,
	outcome_changed: 0,
};
const ev = (o: Partial<EventRow>) => ({ ...base, ...o });

describe("summarize", () => {
	// The same fixture as TestSummarize in internal/stats: both must agree.
	it("matches the Go definitions", () => {
		const s = summarize("p", null, [
			ev({}),
			ev({ tests_selected: 30, est_selected_sec: 15, update_sec: 0, test_sec: 9, exit_code: 1, source: "ci" }),
			ev({ branch: "feat", all_run: 1, test_sec: 40, select_sec: 0, update_sec: 0 }),
			ev({ branch: "feat", tests_selected: 0, est_full_sec: 0, est_selected_sec: 0, select_sec: 0, test_sec: 0, update_sec: 0 }),
			ev({ kind: "verify", test_sec: 60, missed: 2 }),
			ev({ kind: "collect" }),
		]);
		expect(s).toMatchObject({
			runs: 4, ci_runs: 1, all_runs: 1, noop_runs: 1, fail_runs: 1, collects: 1, verifies: 1, missed: 2, miss_runs: 1,
			median_selected_ratio: 0.1, saved_sec: 80, spent_sec: 60, full_wall_sec: 50, run_wall_sec: 5, speedup: 10,
		});
		expect(s.overhead_ratio).toBeCloseTo(7 / 60);
	});
});

describe("grade", () => {
	it("needs enough runs before grading efficiency", () => {
		const g = grade(summarize("p", null, [ev({})]));
		expect(g.find((x) => x.key === "selected")!.level).toBe("none");
		expect(g.find((x) => x.key === "safety")!.level).toBe("warning");
	});
	it("flags a miss as critical", () => {
		const rows = [...Array(5)].map(() => ev({ update_sec: 0 }));
		const g = grade(summarize("p", null, [...rows, ev({ kind: "verify", test_sec: 50, missed: 1 })]));
		expect(Object.fromEntries(g.map((x) => [x.key, x.level]))).toEqual({
			selected: "good", fallback: "good", overhead: "good", speedup: "good", safety: "critical",
		});
		expect(overall(g)).toBe("critical");
	});
});

describe("daily", () => {
	it("fills every day and buckets in the viewer's time zone", () => {
		const since = Date.UTC(2026, 11, 1, 0);
		const until = Date.UTC(2026, 11, 3, 20);
		// 20:00 UTC on Dec 3 is Dec 4 in UTC+7.
		const d = daily([ev({ time: until })], since, until, 420);
		expect(d.map((x) => x.day)).toEqual(["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
		expect(d.at(-1)).toMatchObject({ runs: 1, saved_sec: 45, median_selected_ratio: 0.1 });
		expect(d[0].median_selected_ratio).toBeNull();
	});
});
