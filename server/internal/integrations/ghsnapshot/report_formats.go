package ghsnapshot

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"encoding/xml"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/multica-ai/multica/server/internal/engineering/clauses"
)

type caseReport struct {
	RunID       int64  `json:"run_id,string"`
	Attempt     int64  `json:"attempt,string"`
	PR          int32  `json:"pr,string"`
	Commit      string `json:"commit_sha"`
	Head        string `json:"head_sha"`
	Base        string `json:"base_sha"`
	Environment map[string]string
	Cases       []clauses.TestCase
}

func decodeReport(raw []byte, format string) (caseReport, error) {
	var report caseReport
	z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return report, err
	}
	invalid := errors.New("invalid test artifact")
	files := map[string][]byte{}
	for _, entry := range z.File {
		if (entry.Name != "cases.json" && entry.Name != "junit.xml") || files[entry.Name] != nil || entry.UncompressedSize64 > 8<<20 {
			return report, invalid
		}
		f, err := entry.Open()
		if err != nil {
			return report, err
		}
		defer f.Close()
		data, err := io.ReadAll(io.LimitReader(f, 8<<20+1))
		if err != nil || len(data) > 8<<20 {
			return report, invalid
		}
		files[entry.Name] = data
	}
	if err := json.Unmarshal(files["cases.json"], &report); err != nil {
		return report, err
	}
	switch format {
	case "nextest":
		// Only the original nextest output supplies Rust cases.
		report.Cases, err = nextestCases(files["junit.xml"])
	case "go":
		if len(files) != 1 {
			return report, invalid
		}
		for i, c := range report.Cases {
			file, name, _ := strings.Cut(c.Test, "::")
			pkg, test, _ := strings.Cut(c.CaseID, "::")
			if !strings.HasSuffix(file, "_test.go") || pkg == "" || name == "" || name != test {
				report.Cases[i].CaseID = ""
			}
		}
	default:
		return report, invalid
	}
	return report, err
}

// Nextest's suite is the Cargo binary ID (package plus target). Keep
// Rust module paths intact. A flaky retry has no unique passing execution.
func nextestCases(raw []byte) ([]clauses.TestCase, error) {
	var doc struct {
		XMLName xml.Name `xml:"testsuites"`
		Suites  []struct {
			Binary string `xml:"name,attr"`
			Cases  []struct {
				Name     string                       `xml:"name,attr"`
				Class    string                       `xml:"classname,attr"`
				Started  time.Time                    `xml:"timestamp,attr"`
				Duration string                       `xml:"time,attr"`
				Children []struct{ XMLName xml.Name } `xml:",any"`
			} `xml:"testcase"`
		} `xml:"testsuite"`
	}
	if err := xml.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	var cases []clauses.TestCase
	for _, suite := range doc.Suites {
		for _, c := range suite.Cases {
			id := suite.Binary + "/" + c.Name
			item := clauses.TestCase{Test: id, CaseID: id, Started: c.Started, Result: "pass"}
			if d, err := time.ParseDuration(c.Duration + "s"); err == nil {
				item.Finished = c.Started.Add(d)
			}
			if suite.Binary == "" || c.Name == "" || c.Class != suite.Binary {
				item.CaseID = ""
			}
			for _, child := range c.Children {
				switch child.XMLName.Local {
				case "system-out", "system-err", "properties":
				case "skipped":
					item.Result = "skip"
				default:
					item.Result = "fail"
				}
			}
			cases = append(cases, item)
		}
	}
	return cases, nil
}
