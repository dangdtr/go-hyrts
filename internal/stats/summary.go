package stats

import (
	"sort"
	"time"
)

// Summary aggregates the events of one project, or one branch of it. The
// definitions match the collector's dashboard (collector/README.md).
type Summary struct {
	Project string `json:"project"`
	Branch  string `json:"branch,omitempty"` // empty: every branch

	Runs     int `json:"runs"`      // hyrts run invocations
	CIRuns   int `json:"ci_runs"`   // of which in CI
	AllRuns  int `json:"all_runs"`  // ran every test (fallback)
	NoopRuns int `json:"noop_runs"` // selected nothing
	FailRuns int `json:"fail_runs"` // selected tests failed: feedback without the full suite
	Collects int `json:"collects"`  // full collections
	Verifies int `json:"verifies"`  // hyrts verify invocations
	Missed   int `json:"missed"`    // tests the selection missed, over every verify
	MissRuns int `json:"miss_runs"` // verifies with at least one miss

	// Median share of tests selected, over selective runs (not fallbacks).
	MedianSelected float64 `json:"median_selected_ratio"`
	// Test seconds avoided: sum over runs of est_full - est_selected.
	SavedSec float64 `json:"saved_sec"`
	// Seconds spent in hyrts run: selection, tests and re-collection.
	SpentSec float64 `json:"spent_sec"`
	// Share of SpentSec that was selection and re-collection, not tests.
	Overhead float64 `json:"overhead_ratio"`
	// Median wall time of a full go test (verify or fallback runs); 0 if unknown.
	FullWallSec float64 `json:"full_wall_sec"`
	// Median wall time of a selective run.
	RunWallSec float64 `json:"run_wall_sec"`
	// FullWallSec / RunWallSec when both are known.
	Speedup float64 `json:"speedup"`
}

// Filter selects events.
type Filter struct {
	Project, Branch string
	Since           time.Time
}

func (f Filter) match(e *Event) bool {
	return (f.Project == "" || e.Project == f.Project) &&
		(f.Branch == "" || e.Branch == f.Branch) &&
		!e.Time.Before(f.Since)
}

// Summarize groups events by project and, within it, by branch. For each
// project the result holds the project total first, then its branches by
// number of runs.
func Summarize(events []Event, f Filter) []Summary {
	type key struct{ project, branch string }
	groups := map[key][]*Event{}
	for i := range events {
		e := &events[i]
		if !f.match(e) {
			continue
		}
		groups[key{e.Project, ""}] = append(groups[key{e.Project, ""}], e)
		if e.Branch != "" { // no branch: outside git, or a detached HEAD
			groups[key{e.Project, e.Branch}] = append(groups[key{e.Project, e.Branch}], e)
		}
	}
	var projects []string
	for k := range groups {
		if k.branch == "" {
			projects = append(projects, k.project)
		}
	}
	sort.Strings(projects)
	var out []Summary
	for _, p := range projects {
		out = append(out, summarize(p, "", groups[key{p, ""}]))
		var branches []Summary
		for k, es := range groups {
			if k.project == p && k.branch != "" {
				branches = append(branches, summarize(p, k.branch, es))
			}
		}
		sort.Slice(branches, func(i, j int) bool {
			if branches[i].Runs != branches[j].Runs {
				return branches[i].Runs > branches[j].Runs
			}
			return branches[i].Branch < branches[j].Branch
		})
		out = append(out, branches...)
	}
	return out
}

func summarize(project, branch string, es []*Event) Summary {
	s := Summary{Project: project, Branch: branch}
	var ratios, fullWalls, runWalls []float64
	var overhead float64
	for _, e := range es {
		switch e.Kind {
		case "collect":
			s.Collects++
		case "verify":
			s.Verifies++
			s.Missed += e.Missed
			if e.Missed > 0 {
				s.MissRuns++
			}
			fullWalls = append(fullWalls, e.TestSec)
		case "run":
			s.Runs++
			if e.Source == "ci" {
				s.CIRuns++
			}
			if e.Exit != 0 {
				s.FailRuns++
			}
			spent := e.SelectSec + e.TestSec + e.UpdateSec
			s.SpentSec += spent
			overhead += e.SelectSec + e.UpdateSec
			switch {
			case e.All:
				s.AllRuns++
				fullWalls = append(fullWalls, e.TestSec)
			default:
				if e.TestsSelected == 0 {
					s.NoopRuns++
				}
				if e.TestsTotal > 0 {
					ratios = append(ratios, float64(e.TestsSelected)/float64(e.TestsTotal))
				}
				s.SavedSec += max(0, e.EstFullSec-e.EstSelectedSec)
				runWalls = append(runWalls, e.SelectSec+e.TestSec)
			}
		}
	}
	s.MedianSelected = median(ratios)
	if s.SpentSec > 0 {
		s.Overhead = overhead / s.SpentSec
	}
	s.FullWallSec, s.RunWallSec = median(fullWalls), median(runWalls)
	if s.FullWallSec > 0 && s.RunWallSec > 0 {
		s.Speedup = s.FullWallSec / s.RunWallSec
	}
	return s
}

func median(xs []float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	ys := append([]float64(nil), xs...)
	sort.Float64s(ys)
	m := len(ys) / 2
	if len(ys)%2 == 1 {
		return ys[m]
	}
	return (ys[m-1] + ys[m]) / 2
}
