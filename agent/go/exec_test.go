package main

import (
	"strings"
	"testing"
)

func TestRunCommandCapturesOutput(t *testing.T) {
	result := runCommand("evt-1", "echo hello; echo oops >&2")
	if !result.OK || result.Code != 0 {
		t.Fatalf("expected success, got ok=%v code=%d stderr=%q", result.OK, result.Code, result.Stderr)
	}
	if strings.TrimSpace(result.Stdout) != "hello" {
		t.Errorf("stdout = %q", result.Stdout)
	}
	if strings.TrimSpace(result.Stderr) != "oops" {
		t.Errorf("stderr = %q", result.Stderr)
	}
	if result.EventID != "evt-1" {
		t.Errorf("event id lost: %q", result.EventID)
	}
}

func TestRunCommandReportsExitCode(t *testing.T) {
	result := runCommand("evt-2", "exit 7")
	if result.OK {
		t.Fatal("non-zero exit must not report ok")
	}
	if result.Code != 7 {
		t.Errorf("code = %d, want 7", result.Code)
	}
}

func TestRunCommandTruncatesLargeOutput(t *testing.T) {
	// The report is one POST; an unbounded command must not be able to fill it.
	result := runCommand("evt-3", "yes x | head -c 400000")
	if len(result.Stdout) > maxStdoutBytes+64 {
		t.Fatalf("stdout was not truncated: %d bytes", len(result.Stdout))
	}
	if !strings.Contains(result.Stdout, "truncated") {
		t.Error("truncation must be visible to the operator")
	}
}
