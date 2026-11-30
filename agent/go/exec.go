package main

import (
	"context"
	"os/exec"
	"time"
)

// Output limits: a command may print a lot, and the report is a single POST.
// Truncating here keeps the panel's ingest path bounded.
const (
	maxStdoutBytes = 128 * 1024
	maxStderrBytes = 32 * 1024
	execTimeout    = 60 * time.Second
)

// execResult is what the panel reads back for one submitted command.
type execResult struct {
	EventID string `json:"eventId"`
	OK      bool   `json:"ok"`
	Code    int    `json:"code"`
	Stdout  string `json:"stdout"`
	Stderr  string `json:"stderr"`
}

// runCommand executes one command through the login shell.
//
// Uses `sh -c` rather than parsing arguments so an operator can write a normal
// shell line (pipes, redirection). The agent runs as whatever user the unit
// starts it as, so the privilege level is the operator's own choice at install
// time — there is no additional escalation here.
func runCommand(eventID, command string) execResult {
	ctx, cancel := context.WithTimeout(context.Background(), execTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "sh", "-c", command)
	stdout := &limitedBuffer{limit: maxStdoutBytes}
	stderr := &limitedBuffer{limit: maxStderrBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr

	err := cmd.Run()
	result := execResult{
		EventID: eventID,
		OK:      err == nil,
		Stdout:  stdout.String(),
		Stderr:  stderr.String(),
	}
	if err != nil {
		result.Code = -1
		if exitErr, ok := err.(*exec.ExitError); ok {
			result.Code = exitErr.ExitCode()
		}
		if ctx.Err() == context.DeadlineExceeded {
			result.Stderr = truncate(result.Stderr+"\ncommand timed out after "+execTimeout.String(), maxStderrBytes)
		} else if result.Stderr == "" {
			result.Stderr = err.Error()
		}
	}
	return result
}

// limitedBuffer collects up to limit bytes and notes how much was dropped.
type limitedBuffer struct {
	data      []byte
	limit     int
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	remaining := b.limit - len(b.data)
	if remaining <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > remaining {
		b.data = append(b.data, p[:remaining]...)
		b.truncated = true
		return len(p), nil
	}
	b.data = append(b.data, p...)
	return len(p), nil
}

func (b *limitedBuffer) String() string {
	out := string(b.data)
	if b.truncated {
		out += "\n… output truncated"
	}
	return out
}

// truncate caps a string at limit bytes.
func truncate(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	return text[:limit] + "… output truncated"
}
