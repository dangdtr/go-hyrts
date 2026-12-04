// Package stats records one event per hyrts run or collect, so the effect of
// test selection can be measured over time: how many tests were skipped, how
// much test time that saved, how often everything had to run.
//
// Events are appended to a JSON-lines file (default ~/.hyrts/events.jsonl) and
// can be pushed to a collector over HTTP. Recording never fails the command
// that triggered it. HYRTS_STATS=off turns recording off.
package stats

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"strings"
	"time"
)

// Schema is the event format version; the collector rejects others.
const Schema = 1

// Event is one hyrts run or collect. Test names and file contents are never
// included: only counts and durations.
type Event struct {
	V       int       `json:"v"`
	ID      string    `json:"id"`
	Time    time.Time `json:"time"`
	Kind    string    `json:"kind"`           // run, collect, collect-update, verify
	Project string    `json:"project"`        // module path, or $HYRTS_PROJECT
	Repo    string    `json:"repo,omitempty"` // host/path of the origin remote, no credentials
	Branch  string    `json:"branch,omitempty"`
	Default string    `json:"default_branch,omitempty"`
	Commit  string    `json:"commit,omitempty"`
	Source  string    `json:"source"` // ci or local
	Host    string    `json:"host,omitempty"`
	Hyrts   string    `json:"hyrts"`
	Go      string    `json:"go,omitempty"`

	TestsTotal    int     `json:"tests_total"`
	TestsSelected int     `json:"tests_selected"`
	Packages      int     `json:"packages"`
	ChangedFiles  int     `json:"changed_files"`
	UnusedFiles   int     `json:"unused_files,omitempty"` // changed files no test depends on
	All           bool    `json:"all"`
	AllKind       string  `json:"all_kind,omitempty"` // go_version, build_tags, go_mod, vendor, no_db
	AllReason     string  `json:"all_reason,omitempty"`
	DBAgeSec      float64 `json:"db_age_sec,omitempty"` // since the dependencies were last collected

	// Seconds the tests took during the last collect, summed per test:
	// all of them, and the selected ones. Their difference estimates the
	// test time selection avoided.
	EstFullSec     float64 `json:"est_full_sec"`
	EstSelectedSec float64 `json:"est_selected_sec"`

	SelectSec float64 `json:"select_sec"`           // computing the selection
	TestSec   float64 `json:"test_sec"`             // the go test invocation
	UpdateSec float64 `json:"update_sec,omitempty"` // re-collecting afterwards
	WallSec   float64 `json:"wall_sec"`             // the whole command
	Exit      int     `json:"exit"`

	// Collect and verify: outcomes of the tests that ran.
	Pass int `json:"pass,omitempty"`
	Fail int `json:"fail,omitempty"`
	Skip int `json:"skip,omitempty"`

	// Verify only: the whole suite ran, and Missed counts the tests the
	// selection left out whose outcome differs from the recorded one, the
	// failures selection would have hidden. Safe selection keeps it at 0.
	Missed  int `json:"missed"`
	Changed int `json:"outcome_changed,omitempty"` // tests whose outcome differs, selected or not
}

// Enabled reports whether recording is on.
func Enabled() bool {
	v := strings.ToLower(os.Getenv("HYRTS_STATS"))
	return v != "off" && v != "0" && v != "false"
}

// Dir is where events are kept: $HYRTS_STATS_DIR, else ~/.hyrts.
func Dir() (string, error) {
	if d := os.Getenv("HYRTS_STATS_DIR"); d != "" {
		return d, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".hyrts"), nil
}

const (
	eventsFile = "events.jsonl"
	sentFile   = "events.sent" // byte offset of events.jsonl already pushed
)

// New returns an event with the fields that describe where it ran filled in.
func New(kind, root, module, goVersion string) *Event {
	e := &Event{V: Schema, ID: newID(), Time: time.Now().UTC(), Kind: kind,
		Project: module, Go: goVersion, Hyrts: version(), Source: "local"}
	if p := os.Getenv("HYRTS_PROJECT"); p != "" {
		e.Project = p
	}
	if ci() {
		e.Source = "ci"
		e.Host = first(os.Getenv("CI_RUNNER_DESCRIPTION"), os.Getenv("RUNNER_NAME"))
	} else if h, err := os.Hostname(); err == nil {
		e.Host = h
	}
	e.Commit = first(os.Getenv("CI_COMMIT_SHA"), os.Getenv("GITHUB_SHA"), git(root, "rev-parse", "HEAD"))
	e.Branch = first(os.Getenv("CI_COMMIT_REF_NAME"), os.Getenv("GITHUB_REF_NAME"), git(root, "rev-parse", "--abbrev-ref", "HEAD"))
	if e.Branch == "HEAD" { // detached
		e.Branch = ""
	}
	e.Default = first(os.Getenv("CI_DEFAULT_BRANCH"),
		strings.TrimPrefix(git(root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"), "origin/"))
	e.Repo = RepoName(first(os.Getenv("CI_PROJECT_URL"), githubRepo(), git(root, "remote", "get-url", "origin")))
	return e
}

func githubRepo() string {
	if r := os.Getenv("GITHUB_REPOSITORY"); r != "" {
		return first(os.Getenv("GITHUB_SERVER_URL"), "https://github.com") + "/" + r
	}
	return ""
}

// RepoName turns a remote URL into host/path: scheme, credentials, port and
// a trailing .git are dropped, so CI tokens in clone URLs never leave.
//
//	git@gitlab.com:group/repo.git                 -> gitlab.com/group/repo
//	https://gitlab-ci-token:x@gitlab.com/g/r.git  -> gitlab.com/g/r
func RepoName(remote string) string {
	r := strings.TrimSpace(remote)
	if r == "" {
		return ""
	}
	if i := strings.Index(r, "://"); i >= 0 {
		r = r[i+3:]
	} else if i := strings.Index(r, ":"); i >= 0 && !strings.Contains(r[:i], "/") {
		r = r[:i] + "/" + r[i+1:] // scp-like user@host:path
	}
	if i := strings.Index(r, "/"); i >= 0 {
		host, path := r[:i], r[i:]
		if j := strings.LastIndex(host, "@"); j >= 0 {
			host = host[j+1:]
		}
		if j := strings.Index(host, ":"); j >= 0 {
			host = host[:j]
		}
		r = host + path
	} else if j := strings.LastIndex(r, "@"); j >= 0 {
		r = r[j+1:]
	}
	r = strings.TrimSuffix(strings.TrimSuffix(r, "/"), ".git")
	return strings.ToLower(r)
}

func ci() bool {
	for _, k := range []string{"CI", "GITLAB_CI", "GITHUB_ACTIONS"} {
		if b, _ := strconv.ParseBool(os.Getenv(k)); b {
			return true
		}
	}
	return false
}

func first(vs ...string) string {
	for _, v := range vs {
		if v != "" {
			return v
		}
	}
	return ""
}

func git(dir string, args ...string) string {
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func newID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func version() string {
	bi, ok := debug.ReadBuildInfo()
	if !ok || bi.Main.Version == "" {
		return "unknown"
	}
	return bi.Main.Version
}

// Record appends e to the events file and, when HYRTS_METRICS_URL is set,
// pushes pending events. Problems are reported on log, never returned:
// statistics must not change the outcome of a test run.
func Record(e *Event, log io.Writer) {
	if !Enabled() {
		return
	}
	dir, err := Dir()
	if err == nil {
		err = appendEvent(dir, e)
	}
	if err != nil {
		fmt.Fprintf(log, "hyrts: stats not recorded: %v\n", err)
		return
	}
	if os.Getenv("HYRTS_METRICS_URL") == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := Push(ctx, dir); err != nil {
		fmt.Fprintf(log, "hyrts: stats push failed, kept locally (hyrts stats push retries): %v\n", err)
	}
}

func appendEvent(dir string, e *Event) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(dir, eventsFile), os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	// One write per line: O_APPEND keeps concurrent runs from interleaving.
	_, err = f.Write(append(line, '\n'))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

// Load reads every recorded event, skipping lines it cannot parse.
func Load(dir string) ([]Event, error) {
	f, err := os.Open(filepath.Join(dir, eventsFile))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var out []Event
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		var e Event
		if json.Unmarshal(sc.Bytes(), &e) == nil && e.V == Schema {
			out = append(out, e)
		}
	}
	return out, sc.Err()
}

// maxBatch bounds one request; the collector accepts up to this many lines.
const maxBatch = 500

// Push sends the events not pushed yet to $HYRTS_METRICS_URL (with
// $HYRTS_METRICS_TOKEN as a bearer token) and returns how many were sent.
// The collector ignores ids it has already stored, so a push repeated after
// a lost response does not count anything twice.
func Push(ctx context.Context, dir string) (int, error) {
	url := os.Getenv("HYRTS_METRICS_URL")
	if url == "" {
		return 0, errors.New("HYRTS_METRICS_URL is not set")
	}
	url = strings.TrimRight(url, "/") + "/v1/events"
	data, err := os.ReadFile(filepath.Join(dir, eventsFile))
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	off := sentOffset(dir)
	if off > int64(len(data)) { // file was truncated or replaced
		off = 0
	}
	sent := 0
	for off < int64(len(data)) {
		// Whole lines only: a run may be appending right now.
		end := off
		var batch bytes.Buffer
		n := 0
		for n < maxBatch {
			i := bytes.IndexByte(data[end:], '\n')
			if i < 0 {
				break
			}
			line := data[end : end+int64(i)+1]
			end += int64(i) + 1
			if len(bytes.TrimSpace(line)) == 0 {
				continue
			}
			batch.Write(line)
			n++
		}
		if end == off {
			break
		}
		if n > 0 {
			if err := post(ctx, url, batch.Bytes()); err != nil {
				return sent, err
			}
			sent += n
		}
		off = end
		if err := os.WriteFile(filepath.Join(dir, sentFile), []byte(strconv.FormatInt(off, 10)), 0o600); err != nil {
			return sent, err
		}
	}
	return sent, nil
}

func sentOffset(dir string) int64 {
	b, err := os.ReadFile(filepath.Join(dir, sentFile))
	if err != nil {
		return 0
	}
	n, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
	if err != nil || n < 0 {
		return 0
	}
	return n
}

func post(ctx context.Context, url string, body []byte) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/x-ndjson")
	req.Header.Set("User-Agent", "hyrts/"+version())
	if t := os.Getenv("HYRTS_METRICS_TOKEN"); t != "" {
		req.Header.Set("Authorization", "Bearer "+t)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("%s: %s %s", url, resp.Status, strings.TrimSpace(string(msg)))
	}
	return nil
}
