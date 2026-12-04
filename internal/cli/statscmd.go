package cli

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"text/tabwriter"
	"time"

	"github.com/dangdtr/go-hyrts/internal/stats"
)

func cmdStats(args []string, stdout, stderr io.Writer) error {
	if len(args) > 0 && args[0] == "push" {
		dir, err := stats.Dir()
		if err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		n, err := stats.Push(ctx, dir)
		fmt.Fprintf(stdout, "hyrts: pushed %d events\n", n)
		return err
	}
	fs := flag.NewFlagSet("stats", flag.ContinueOnError)
	fs.SetOutput(stderr)
	project := fs.String("project", "", "")
	branch := fs.String("branch", "", "")
	days := fs.Int("days", 30, "")
	asJSON := fs.Bool("json", false, "")
	if err := fs.Parse(args); err != nil {
		return err
	}
	dir, err := stats.Dir()
	if err != nil {
		return err
	}
	events, err := stats.Load(dir)
	if err != nil {
		return err
	}
	f := stats.Filter{Project: *project, Branch: *branch}
	if *days > 0 {
		f.Since = time.Now().AddDate(0, 0, -*days)
	}
	sums := stats.Summarize(events, f)
	if *asJSON {
		if sums == nil {
			sums = []stats.Summary{}
		}
		return json.NewEncoder(stdout).Encode(sums)
	}
	if len(sums) == 0 {
		fmt.Fprintf(stdout, "hyrts: no recorded runs in %s\n", dir)
		return nil
	}
	tw := tabwriter.NewWriter(stdout, 0, 0, 2, ' ', tabwriter.AlignRight)
	fmt.Fprintln(tw, "project / branch\truns\tci\tselected\tall\tnone\tfailed\tsaved\tspent\toverhead\tspeedup\tverify\tmissed\t")
	for _, s := range sums {
		name := s.Project
		if s.Branch != "" {
			name = "  " + s.Branch
		}
		fmt.Fprintf(tw, "%s\t%d\t%d\t%s\t%s\t%s\t%d\t%s\t%s\t%s\t%s\t%d\t%d\t\n",
			name, s.Runs, s.CIRuns, pct(s.MedianSelected, s.Runs-s.AllRuns), share(s.AllRuns, s.Runs),
			share(s.NoopRuns, s.Runs), s.FailRuns, dur(s.SavedSec), dur(s.SpentSec), pct(s.Overhead, s.Runs),
			speed(s.Speedup), s.Verifies, s.Missed)
	}
	tw.Flush()
	fmt.Fprintf(stdout, "\nlast %d days; selected = median share of tests per selective run; saved = test time not run\n"+
		"(from collect timings); speedup = full go test / selective run, median wall time; missed = from hyrts verify\n", *days)
	return nil
}

func pct(x float64, n int) string {
	if n == 0 {
		return "-"
	}
	return fmt.Sprintf("%.0f%%", x*100)
}

func share(k, n int) string {
	if n == 0 {
		return "-"
	}
	return fmt.Sprintf("%.0f%%", float64(k)/float64(n)*100)
}

func dur(sec float64) string {
	switch {
	case sec >= 3600:
		return fmt.Sprintf("%.1fh", sec/3600)
	case sec >= 60:
		return fmt.Sprintf("%.0fm", sec/60)
	default:
		return fmt.Sprintf("%.0fs", sec)
	}
}

func speed(x float64) string {
	if x == 0 {
		return "-"
	}
	return fmt.Sprintf("%.1fx", x)
}
