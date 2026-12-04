package cli

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/dangdtr/go-hyrts/internal/db"
	"github.com/dangdtr/go-hyrts/internal/stats"
)

var fixture = map[string]string{
	"go.mod": "module example.com/demo\n\ngo 1.22\n",
	"calc/calc.go": `package calc

// Scale multiplies results.
const Scale = 1

type Op int

func Add(a, b int) int { return (a + b) * Scale }

func Mul(a, b int) int { return a * b * Scale }

func (o Op) Apply(a, b int) int {
	if o == 0 {
		return Add(a, b)
	}
	return Mul(a, b)
}
`,
	"calc/calc_test.go": `package calc

import (
	"os"
	"testing"
)

func TestAdd(t *testing.T) {
	if Add(1, 2) != 3 {
		t.Fatal("add")
	}
}

func TestMul(t *testing.T) {
	if Mul(2, 3) != 6 {
		t.Fatal("mul")
	}
}

func TestData(t *testing.T) {
	if _, err := os.ReadFile("testdata/x.txt"); err != nil {
		t.Fatal(err)
	}
}
`,
	"calc/testdata/x.txt": "hello\n",
	"app/app.go": `package app

import "example.com/demo/calc"

func Sum(xs ...int) int {
	s := 0
	for _, x := range xs {
		s = calc.Add(s, x)
	}
	return s
}
`,
	"app/app_test.go": `package app

import "testing"

func TestSum(t *testing.T) {
	if Sum(1, 2, 3) != 6 {
		t.Fatal("sum")
	}
}
`,
	"other/other.go":      "package other\n\nfunc Hi() string { return \"hi\" }\n",
	"other/other_test.go": "package other\n\nimport \"testing\"\n\nfunc TestHi(t *testing.T) {\n\tif Hi() != \"hi\" {\n\t\tt.Fatal()\n\t}\n}\n",
	"docs/readme.md":      "# demo\n",
	"lint/lint.go":        "package lint\n",
	"lint/lint_test.go": `package lint

import (
	"os"
	"strings"
	"testing"
)

// TestNoPanic scans source code, like a custom lint rule.
func TestNoPanic(t *testing.T) {
	src, err := os.ReadFile("../app/app.go")
	if err != nil || strings.Contains(string(src), "panic(") {
		t.Fatal("panic in app")
	}
}
`,
}

func writeFiles(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for p, c := range files {
		full := filepath.Join(root, p)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(c), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func selected(t *testing.T, root string) (all bool, ids []string) {
	t.Helper()
	var out, errb bytes.Buffer
	if code := Main([]string{"select", "-C", root, "-json"}, &out, &errb); code != 0 {
		t.Fatalf("select exit %d: %s", code, errb.String())
	}
	var r struct {
		All      bool
		Selected []struct{ ID string }
	}
	if err := json.Unmarshal(out.Bytes(), &r); err != nil {
		t.Fatalf("%v: %s", err, out.String())
	}
	for _, s := range r.Selected {
		ids = append(ids, strings.TrimPrefix(s.ID, "example.com/demo/"))
	}
	sort.Strings(ids)
	return r.All, ids
}

func TestEndToEnd(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs a module")
	}
	root := t.TempDir()
	writeFiles(t, root, fixture)
	var out, errb bytes.Buffer
	if code := Main([]string{"collect", "-C", root, "-j", "2"}, &out, &errb); code != 0 {
		t.Fatalf("collect exit %d: %s%s", code, out.String(), errb.String())
	}

	cases := []struct {
		name  string
		files map[string]string
		all   bool
		want  string
	}{
		{name: "no change"},
		{name: "comment and layout only", files: map[string]string{"calc/calc.go": strings.Replace(
			strings.Replace(fixture["calc/calc.go"], "// Scale multiplies results.", "// Scale scales.", 1),
			"func Mul(a, b int) int { return a * b * Scale }", "func Mul(a, b int) int {\n\treturn a * b * Scale // product\n}", 1)}},
		{name: "function body", files: map[string]string{"calc/calc.go": strings.Replace(fixture["calc/calc.go"], "a * b * Scale", "b * a * Scale", 1)},
			want: "calc.TestMul"},
		{name: "transitive callee", files: map[string]string{"calc/calc.go": strings.Replace(fixture["calc/calc.go"], "(a + b) * Scale", "(b + a) * Scale", 1)},
			want: "app.TestSum calc.TestAdd"},
		{name: "source file scanned by a test", files: map[string]string{"app/app.go": strings.Replace(fixture["app/app.go"], "s := 0", "s := 0 // sum", 1)},
			want: "lint.TestNoPanic"},
		{name: "data file read at runtime", files: map[string]string{"calc/testdata/x.txt": "bye\n"},
			want: "calc.TestData"},
		{name: "new file in a directory a test lists", files: map[string]string{"calc/testdata/y.txt": "new\n"}},
		{name: "const change falls back to linking packages", files: map[string]string{"calc/calc.go": strings.Replace(fixture["calc/calc.go"], "Scale = 1", "Scale = 1 + 0", 1)},
			want: "app.TestSum calc.TestAdd calc.TestData calc.TestMul"},
		{name: "new method on existing type", files: map[string]string{"calc/calc.go": fixture["calc/calc.go"] + "\nfunc (o Op) String() string { return \"op\" }\n"},
			want: "app.TestSum calc.TestAdd calc.TestData calc.TestMul"},
		{name: "new plain function", files: map[string]string{"calc/calc.go": fixture["calc/calc.go"] + "\nfunc Sub(a, b int) int { return a - b }\n"}},
		{name: "new type with methods", files: map[string]string{"calc/calc.go": fixture["calc/calc.go"] + "\ntype T struct{}\n\nfunc (T) String() string { return \"t\" }\n"}},
		{name: "test function", files: map[string]string{"calc/calc_test.go": strings.Replace(fixture["calc/calc_test.go"], "Add(1, 2) != 3", "Add(2, 1) != 3", 1)},
			want: "calc.TestAdd"},
		{name: "new test", files: map[string]string{"other/other_test.go": fixture["other/other_test.go"] + "\nfunc TestHi2(t *testing.T) {}\n"},
			want: "other.TestHi2"},
		{name: "test helper", files: map[string]string{"calc/helper_test.go": "package calc\n\nfunc helper() {}\n"}},
		{name: "docs", files: map[string]string{"docs/readme.md": "# changed\n"}},
		{name: "go.mod", files: map[string]string{"go.mod": fixture["go.mod"] + "\n// touched\n"}, all: true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			writeFiles(t, root, c.files)
			defer func() {
				for p := range c.files {
					if orig, ok := fixture[p]; ok {
						writeFiles(t, root, map[string]string{p: orig})
					} else {
						os.Remove(filepath.Join(root, p))
					}
				}
			}()
			all, ids := selected(t, root)
			if all != c.all {
				t.Fatalf("all = %v, want %v", all, c.all)
			}
			if c.all {
				return
			}
			if got := strings.Join(ids, " "); got != c.want {
				t.Errorf("selected %q, want %q", got, c.want)
			}
		})
	}
}

func mustRun(t *testing.T, args ...string) string {
	t.Helper()
	var out, errb bytes.Buffer
	if code := Main(args, &out, &errb); code != 0 {
		t.Fatalf("%v: exit %d: %s%s", args, code, out.String(), errb.String())
	}
	return out.String()
}

// TestUpdate checks the incremental mode: after `collect -update`, the
// re-collected tests carry their new dependencies and the others keep theirs.
func TestUpdate(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs a module")
	}
	root := t.TempDir()
	writeFiles(t, root, fixture)
	mustRun(t, "collect", "-C", root, "-j", "4", "-p", "2")

	// Mul now delegates to a new function: only TestMul is affected.
	calc := strings.Replace(fixture["calc/calc.go"], "func Mul(a, b int) int { return a * b * Scale }",
		"func Mul(a, b int) int { return mul(a, b) * Scale }\n\nfunc mul(a, b int) int { return a * b }", 1)
	writeFiles(t, root, map[string]string{"calc/calc.go": calc})
	if _, ids := selected(t, root); strings.Join(ids, " ") != "calc.TestMul" {
		t.Fatalf("before update: %v", ids)
	}
	if out := mustRun(t, "collect", "-C", root, "-update"); !strings.Contains(out, "updated 1 of") {
		t.Fatalf("update: %s", out)
	}
	if _, ids := selected(t, root); len(ids) != 0 {
		t.Fatalf("right after update nothing should be selected, got %v", ids)
	}

	// The new function is now a recorded dependency of TestMul.
	writeFiles(t, root, map[string]string{"calc/calc.go": strings.Replace(calc, "return a * b }", "return b * a }", 1)})
	if _, ids := selected(t, root); strings.Join(ids, " ") != "calc.TestMul" {
		t.Errorf("change to new function: %v, want calc.TestMul", ids)
	}
	// Tests that were not re-collected keep their dependencies.
	writeFiles(t, root, map[string]string{"calc/calc.go": strings.Replace(calc, "(a + b) * Scale", "(b + a) * Scale", 1)})
	if _, ids := selected(t, root); strings.Join(ids, " ") != "app.TestSum calc.TestAdd" {
		t.Errorf("change to Add: %v, want app.TestSum calc.TestAdd", ids)
	}
}

func TestMain(m *testing.M) {
	// Never write to the developer's ~/.hyrts or push from tests.
	dir, err := os.MkdirTemp("", "hyrts-stats")
	if err != nil {
		panic(err)
	}
	os.Setenv("HYRTS_STATS_DIR", dir)
	os.Unsetenv("HYRTS_METRICS_URL")
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

func loadEvents(t *testing.T) []stats.Event {
	t.Helper()
	es, err := stats.Load(os.Getenv("HYRTS_STATS_DIR"))
	if err != nil {
		t.Fatal(err)
	}
	return es
}

// TestStatsAndVerify checks the events of collect, run and verify, and that
// verify reports a test whose outcome flipped without being selected.
func TestStatsAndVerify(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs a module")
	}
	t.Setenv("HYRTS_STATS_DIR", t.TempDir())
	t.Setenv("HYRTS_PROJECT", "")
	root := t.TempDir()
	writeFiles(t, root, fixture)
	mustRun(t, "collect", "-C", root, "-j", "2")

	// Break Mul: run selects TestMul only and fails.
	writeFiles(t, root, map[string]string{"calc/calc.go": strings.Replace(fixture["calc/calc.go"], "a * b * Scale", "a + b*Scale", 1)})
	var out, errb bytes.Buffer
	if code := Main([]string{"run", "-C", root}, &out, &errb); code == 0 {
		t.Fatalf("run should fail: %s%s", out.String(), errb.String())
	}
	// verify: TestMul flipped pass -> fail but was selected, so nothing is missed.
	out.Reset()
	if code := Main([]string{"verify", "-C", root}, &out, &errb); code != 1 {
		t.Fatalf("verify exit %d, want go test's 1: %s", code, out.String())
	}
	if !strings.Contains(out.String(), "1 changed outcome, 0 missed") {
		t.Fatalf("verify: %s", out.String())
	}

	// Forge an incomplete record: TestHi is recorded as depending on nothing,
	// so breaking Hi does not select it, and only verify sees the failure.
	dbPath := filepath.Join(root, ".hyrts", "db.json")
	d, err := db.Load(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	hi := d.Tests["example.com/demo/other.TestHi"]
	hi.Funcs, hi.Paths, hi.Dirs = nil, nil, nil
	if err := d.Save(dbPath); err != nil {
		t.Fatal(err)
	}
	writeFiles(t, root, map[string]string{
		"calc/calc.go":   fixture["calc/calc.go"],
		"other/other.go": strings.Replace(fixture["other/other.go"], `"hi"`, `"ho"`, 1),
	})
	out.Reset()
	if code := Main([]string{"verify", "-C", root}, &out, &errb); code != 3 {
		t.Fatalf("verify exit %d, want 3: %s", code, out.String())
	}
	if !strings.Contains(out.String(), "missed example.com/demo/other.TestHi (pass -> fail)") {
		t.Fatalf("verify: %s", out.String())
	}

	es := loadEvents(t)
	var kinds []string
	for _, e := range es {
		kinds = append(kinds, e.Kind)
	}
	if strings.Join(kinds, " ") != "collect run verify verify" {
		t.Fatalf("events: %v", kinds)
	}
	c, r, v1, v2 := es[0], es[1], es[2], es[3]
	if c.Project != "example.com/demo" || c.TestsTotal != 6 || c.Pass != 6 || c.WallSec <= 0 {
		t.Errorf("collect: %+v", c)
	}
	if r.TestsTotal != 6 || r.TestsSelected != 1 || r.Packages != 1 || r.ChangedFiles != 1 || r.All ||
		r.Exit != 1 || r.TestSec <= 0 || r.EstFullSec < r.EstSelectedSec || r.DBAgeSec <= 0 {
		t.Errorf("run: %+v", r)
	}
	if v1.Missed != 0 || v1.Changed != 1 || v1.Fail != 1 || v2.Missed != 1 || v2.Exit != 3 {
		t.Errorf("verify: %+v / %+v", v1, v2)
	}

	// The summary sees one project with one selective run.
	out.Reset()
	if code := Main([]string{"stats", "-json"}, &out, &errb); code != 0 {
		t.Fatalf("stats: %s", errb.String())
	}
	var sums []stats.Summary
	if err := json.Unmarshal(out.Bytes(), &sums); err != nil || len(sums) == 0 {
		t.Fatalf("%v: %s", err, out.String())
	}
	if s := sums[0]; s.Project != "example.com/demo" || s.Runs != 1 || s.FailRuns != 1 || s.Verifies != 2 || s.Missed != 1 {
		t.Errorf("summary: %+v", s)
	}
}

func TestAllKind(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs a module")
	}
	t.Setenv("HYRTS_STATS_DIR", t.TempDir())
	root := t.TempDir()
	writeFiles(t, root, fixture)
	mustRun(t, "collect", "-C", root, "-j", "2")
	writeFiles(t, root, map[string]string{"go.mod": fixture["go.mod"] + "\n// touched\n"})
	mustRun(t, "run", "-C", root)
	es := loadEvents(t)
	if e := es[len(es)-1]; !e.All || e.AllKind != "go_mod" || e.TestsSelected != e.TestsTotal {
		t.Fatalf("%+v", e)
	}
}
