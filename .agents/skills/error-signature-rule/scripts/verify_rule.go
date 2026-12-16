// verify_rule.go verifies an error-signature rule against sample raw errors.
//
// It compiles the pattern with Go's RE2 engine (the same engine used by
// service/error_signature.go), expands the signature template against the
// first match exactly as ClassifyError does, and reports the result for each
// input. It exits non-zero when the pattern is invalid or an input does not
// match.
//
// Usage from the repository root:
//
//	go run .agents/skills/error-signature-rule/scripts/verify_rule.go \
//	  -pattern 'Cannot fetch content from the provided URL\.' \
//	  -signature 'Cannot fetch content from the provided URL' \
//	  'raw error one' 'raw error two'
package main

import (
	"flag"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

// templateRef matches ${name}, ${1}, or $1 references inside a signature
// template. It deliberately runs on a copy with $$ literals removed so that a
// literal dollar does not cause a false warning about the following text.
var templateRef = regexp.MustCompile(`\$(?:\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}|([0-9]+))`)

func checkTemplateRefs(re *regexp.Regexp, tmpl string) {
	scanned := strings.ReplaceAll(tmpl, "$$", "")
	names := re.SubexpNames()
	for _, ref := range templateRef.FindAllStringSubmatch(scanned, -1) {
		if name := ref[1]; name != "" {
			if n, err := strconv.Atoi(name); err == nil {
				if n > re.NumSubexp() {
					fmt.Fprintf(os.Stderr, "WARNING: signature references ${%d} but pattern has %d capture group(s)\n", n, re.NumSubexp())
				}
				continue
			}
			found := false
			for i, n := range names {
				if i > 0 && n == name {
					found = true
					break
				}
			}
			if !found {
				fmt.Fprintf(os.Stderr, "WARNING: signature references unknown named group ${%s}\n", name)
			}
			continue
		}
		n, err := strconv.Atoi(ref[2])
		if err != nil {
			continue
		}
		if n > re.NumSubexp() {
			fmt.Fprintf(os.Stderr, "WARNING: signature references ${%d} but pattern has %d capture group(s)\n", n, re.NumSubexp())
		}
	}
}

func truncate(s string) string {
	const maxLen = 200
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}

func main() {
	pattern := flag.String("pattern", "", "Go RE2 regex for the rule (required)")
	signature := flag.String("signature", "", "normalized signature text or ${n} template (required)")
	flag.Parse()
	inputs := flag.Args()

	if *pattern == "" || *signature == "" || len(inputs) == 0 {
		fmt.Fprintln(os.Stderr, "usage: go run verify_rule.go -pattern '...' -signature '...' 'raw error' ['raw error' ...]")
		os.Exit(2)
	}

	re, err := regexp.Compile(*pattern)
	if err != nil {
		fmt.Fprintf(os.Stderr, "INVALID PATTERN: %v\n", err)
		os.Exit(1)
	}
	checkTemplateRefs(re, *signature)

	failed := false
	for _, input := range inputs {
		match := re.FindStringSubmatchIndex(input)
		if match == nil {
			fmt.Printf("NO MATCH: %s\n", truncate(input))
			failed = true
			continue
		}
		out := string(re.ExpandString(nil, *signature, input, match))
		fmt.Printf("MATCH: %s\n", out)
	}
	if failed {
		os.Exit(1)
	}
}
