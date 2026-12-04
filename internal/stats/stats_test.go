package stats

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRepoName(t *testing.T) {
	for in, want := range map[string]string{
		"git@github.com:dangdtr/go-hyrts.git":                     "github.com/dangdtr/go-hyrts",
		"git@gitlab.com:Group/Sub/Repo.git":                       "gitlab.com/group/sub/repo",
		"https://gitlab-ci-token:glcbt-secret@gitlab.com/g/r.git": "gitlab.com/g/r",
		"https://user:pass@example.com:8443/a/b/":                 "example.com/a/b",
		"ssh://git@gitlab.example.com:2222/platform/shield.git":   "gitlab.example.com/platform/shield",
		"https://gitlab.com/platform-core-ops/shield":             "gitlab.com/platform-core-ops/shield",
		"": "",
	} {
		if got := RepoName(in); got != want {
			t.Errorf("RepoName(%q) = %q, want %q", in, got, want)
		}
		if strings.Contains(RepoName(in), "secret") || strings.Contains(RepoName(in), "pass") {
			t.Errorf("RepoName(%q) leaks credentials", in)
		}
	}
}

func TestNewFromCI(t *testing.T) {
	t.Setenv("GITLAB_CI", "true")
	t.Setenv("CI_COMMIT_SHA", "abc123")
	t.Setenv("CI_COMMIT_REF_NAME", "feature/x")
	t.Setenv("CI_DEFAULT_BRANCH", "main")
	t.Setenv("CI_PROJECT_URL", "https://gitlab.com/g/shield")
	t.Setenv("CI_RUNNER_DESCRIPTION", "shield-mac")
	t.Setenv("HYRTS_PROJECT", "")
	e := New("run", t.TempDir(), "example.com/m", "go1.27")
	if e.Source != "ci" || e.Commit != "abc123" || e.Branch != "feature/x" || e.Default != "main" ||
		e.Repo != "gitlab.com/g/shield" || e.Host != "shield-mac" || e.Project != "example.com/m" || e.V != Schema {
		t.Fatalf("%+v", e)
	}
	t.Setenv("HYRTS_PROJECT", "shield")
	if e := New("run", t.TempDir(), "example.com/m", ""); e.Project != "shield" {
		t.Fatalf("HYRTS_PROJECT ignored: %q", e.Project)
	}
}

func TestRecordAndPush(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HYRTS_STATS_DIR", dir)
	t.Setenv("HYRTS_STATS", "")
	var mu sync.Mutex
	var got []string
	fail := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/events" || r.Header.Get("Authorization") != "Bearer tok" ||
			r.Header.Get("Content-Type") != "application/x-ndjson" {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if fail {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		b, _ := io.ReadAll(r.Body)
		got = append(got, strings.Split(strings.TrimSpace(string(b)), "\n")...)
	}))
	defer srv.Close()
	t.Setenv("HYRTS_METRICS_URL", srv.URL+"/")
	t.Setenv("HYRTS_METRICS_TOKEN", "tok")

	var log strings.Builder
	Record(&Event{V: Schema, ID: "a", Time: time.Now(), Kind: "run", Project: "p"}, &log)
	if !strings.Contains(log.String(), "push failed") {
		t.Fatalf("a failed push should be reported: %q", log.String())
	}
	if es, _ := Load(dir); len(es) != 1 {
		t.Fatalf("event must be kept locally when the push fails, got %d", len(es))
	}

	mu.Lock()
	fail = false
	mu.Unlock()
	// A partial line (a run still writing) must not be sent.
	f, _ := os.OpenFile(filepath.Join(dir, eventsFile), os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`{"v":1,"id":"partial"`)
	f.Close()
	n, err := Push(context.Background(), dir)
	if err != nil || n != 1 || len(got) != 1 || !strings.Contains(got[0], `"id":"a"`) {
		t.Fatalf("push: n=%d err=%v got=%q", n, err, got)
	}
	// Finish the line and add one: only the new lines go out.
	f, _ = os.OpenFile(filepath.Join(dir, eventsFile), os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`,"kind":"run","project":"p"}` + "\n")
	f.Close()
	log.Reset()
	Record(&Event{V: Schema, ID: "b", Kind: "run", Project: "p"}, &log)
	if log.Len() != 0 || len(got) != 3 || !strings.Contains(got[1], "partial") || !strings.Contains(got[2], `"id":"b"`) {
		t.Fatalf("log=%q got=%q", log.String(), got)
	}
	if n, err := Push(context.Background(), dir); n != 0 || err != nil {
		t.Fatalf("nothing left to push: n=%d err=%v", n, err)
	}
}

func TestPushBatches(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HYRTS_STATS_DIR", dir)
	var requests, lines int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		requests++
		lines += strings.Count(string(b), "\n")
	}))
	defer srv.Close()
	t.Setenv("HYRTS_METRICS_URL", srv.URL)
	for i := 0; i < maxBatch+20; i++ {
		if err := appendEvent(dir, &Event{V: Schema, ID: "x", Kind: "run"}); err != nil {
			t.Fatal(err)
		}
	}
	n, err := Push(context.Background(), dir)
	if err != nil || n != maxBatch+20 || requests != 2 || lines != maxBatch+20 {
		t.Fatalf("n=%d err=%v requests=%d lines=%d", n, err, requests, lines)
	}
}

func TestDisabled(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HYRTS_STATS_DIR", dir)
	t.Setenv("HYRTS_STATS", "off")
	Record(&Event{V: Schema, ID: "a"}, io.Discard)
	if _, err := os.Stat(filepath.Join(dir, eventsFile)); !os.IsNotExist(err) {
		t.Fatalf("HYRTS_STATS=off must not write: %v", err)
	}
}

func TestSummarize(t *testing.T) {
	now := time.Now()
	ev := func(kind, branch string, mod func(*Event)) Event {
		e := Event{V: Schema, Kind: kind, Project: "p", Branch: branch, Time: now, Source: "local"}
		if mod != nil {
			mod(&e)
		}
		return e
	}
	events := []Event{
		ev("run", "main", func(e *Event) {
			e.TestsTotal, e.TestsSelected, e.EstFullSec, e.EstSelectedSec = 100, 10, 50, 5
			e.SelectSec, e.TestSec, e.UpdateSec = 1, 4, 5
		}),
		ev("run", "main", func(e *Event) {
			e.TestsTotal, e.TestsSelected, e.EstFullSec, e.EstSelectedSec = 100, 30, 50, 15
			e.SelectSec, e.TestSec, e.Exit, e.Source = 1, 9, 1, "ci"
		}),
		ev("run", "feat", func(e *Event) { e.TestsTotal, e.All, e.TestSec = 100, true, 40 }),
		ev("run", "feat", func(e *Event) { e.TestsTotal = 100 }),
		ev("verify", "main", func(e *Event) { e.TestSec, e.Missed = 60, 2 }),
		ev("collect", "main", nil),
		ev("run", "main", func(e *Event) { e.Project = "other" }),
		ev("run", "main", func(e *Event) { e.Time = now.AddDate(0, 0, -40) }),
	}
	sums := Summarize(events, Filter{Project: "p", Since: now.AddDate(0, 0, -30)})
	if len(sums) != 3 || sums[0].Branch != "" || sums[1].Branch != "feat" || sums[2].Branch != "main" {
		t.Fatalf("grouping: %+v", sums)
	}
	p := sums[0]
	want := Summary{Project: "p", Runs: 4, CIRuns: 1, AllRuns: 1, NoopRuns: 1, FailRuns: 1, Collects: 1,
		Verifies: 1, Missed: 2, MissRuns: 1, MedianSelected: 0.1, SavedSec: 80, SpentSec: 60,
		Overhead: 7.0 / 60, FullWallSec: 50, RunWallSec: 5, Speedup: 10}
	if p != want {
		t.Fatalf("project summary\n got %+v\nwant %+v", p, want)
	}
	if m := sums[2]; m.Runs != 2 || m.MedianSelected != 0.2 || m.Speedup != 60.0/7.5 {
		t.Fatalf("main: %+v", m)
	}
}

func TestSummarizeNoBranch(t *testing.T) {
	sums := Summarize([]Event{{V: Schema, Kind: "run", Project: "p"}, {V: Schema, Kind: "run", Project: "p", Branch: "main"}}, Filter{})
	if len(sums) != 2 || sums[0].Runs != 2 || sums[1].Branch != "main" || sums[1].Runs != 1 {
		t.Fatalf("%+v", sums)
	}
}
