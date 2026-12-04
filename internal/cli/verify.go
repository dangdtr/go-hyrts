package cli

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
	"time"

	"github.com/dangdtr/go-hyrts/internal/db"
	"github.com/dangdtr/go-hyrts/internal/stats"
)

// cmdVerify measures the safety of the selection: it computes the selection,
// runs the whole suite anyway, and counts the tests the selection left out
// whose outcome differs from the one recorded at collect time. Those are the
// failures (or fixes) a selective run would not have shown.
//
// Exit codes: 3 when a test was missed, otherwise that of go test.
func cmdVerify(args []string, stdout, stderr io.Writer) (err error) {
	var goFlags []string
	for i, a := range args {
		if a == "--" {
			args, goFlags = args[:i], args[i+1:]
			break
		}
	}
	fs := flag.NewFlagSet("verify", flag.ContinueOnError)
	fs.SetOutput(stderr)
	var c common
	c.register(fs)
	always := fs.String("always", "", "")
	if err := fs.Parse(args); err != nil {
		return err
	}
	goFlags = append(fs.Args(), goFlags...)
	root, dbPath, err := c.resolve()
	if err != nil {
		return err
	}
	start := time.Now()
	old, r, err := selectTests(root, dbPath, c.tags, *always)
	if err != nil {
		return err
	}
	e := newEvent("verify", root, old)
	fillSelection(e, old, r)
	e.SelectSec = time.Since(start).Seconds()
	report(stdout, r, false, time.Since(start))

	gargs := append([]string{"test", "-json"}, goFlags...)
	if c.tags != "" {
		gargs = append(gargs, "-tags", c.tags)
	}
	gargs = append(gargs, "./...")
	fmt.Fprintln(stderr, "hyrts: go", shellJoin(gargs))
	cmd := exec.Command("go", gargs...)
	cmd.Dir, cmd.Stderr, cmd.Stdin = root, stderr, os.Stdin
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	tstart := time.Now()
	if err := cmd.Start(); err != nil {
		return err
	}
	outcome, perr := readTestJSON(pipe, stdout)
	runErr := cmd.Wait()
	e.TestSec = time.Since(tstart).Seconds()
	if perr != nil {
		return perr
	}

	var missed []string
	for id, status := range outcome {
		switch status {
		case "pass":
			e.Pass++
		case "fail":
			e.Fail++
		case "skip":
			e.Skip++
		}
		rec := old.Tests[id]
		changed := rec != nil && differs(rec.Status, status) || rec == nil && status == "fail"
		if !changed {
			continue
		}
		e.Changed++
		if !r.All && r.Selected[id] == nil {
			missed = append(missed, id)
		}
	}
	sort.Strings(missed)
	e.Missed = len(missed)
	fmt.Fprintf(stdout, "hyrts verify: %d tests ran, %d changed outcome, %d missed by the selection\n",
		len(outcome), e.Changed, e.Missed)
	for _, id := range missed {
		was := "new"
		if t := old.Tests[id]; t != nil {
			was = t.Status
		}
		fmt.Fprintf(stdout, "  missed %s (%s -> %s)\n", id, was, outcome[id])
	}
	e.WallSec = time.Since(start).Seconds()
	if len(missed) > 0 {
		err = exitCode(3)
	} else {
		err = runErr
	}
	e.Exit = exitOf(err)
	stats.Record(e, stderr)
	return err
}

// differs reports a pass/fail flip; skips and tests that did not run say
// nothing about the selection.
func differs(was, now string) bool {
	return (was == "pass" || was == "fail") && (now == "pass" || now == "fail") && was != now
}

// readTestJSON consumes `go test -json`, echoes the test output to w and
// returns the outcome of every top-level test by id.
func readTestJSON(r io.Reader, w io.Writer) (map[string]string, error) {
	out := map[string]string{}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64<<10), 16<<20)
	for sc.Scan() {
		var ev struct {
			Action, Package, Test, Output string
		}
		if json.Unmarshal(sc.Bytes(), &ev) != nil {
			fmt.Fprintln(w, sc.Text()) // not an event: build output
			continue
		}
		switch ev.Action {
		case "output":
			io.WriteString(w, ev.Output)
		case "pass", "fail", "skip":
			if ev.Test != "" && !strings.Contains(ev.Test, "/") {
				out[db.ID(ev.Package, ev.Test)] = ev.Action
			}
		}
	}
	return out, sc.Err()
}
