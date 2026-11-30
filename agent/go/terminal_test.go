package main

import (
	"encoding/json"
	"os"
	"testing"
)

// The terminal protocol is binary bytes plus control JSON; the panel forwards
// both untouched, so the shape here is the contract.
func TestControlMessageRoundTrip(t *testing.T) {
	raw := mustJSON(controlMessage{Type: controlResize, Cols: 120, Rows: 40})
	var decoded controlMessage
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if decoded.Type != controlResize || decoded.Cols != 120 || decoded.Rows != 40 {
		t.Fatalf("decoded = %+v", decoded)
	}

	raw = mustJSON(controlMessage{Type: controlReady})
	if string(raw) != `{"type":"ready"}` {
		t.Fatalf("ready frame = %s", raw)
	}
}

// shellPath must resolve to something that exists: a PTY pointed at a missing
// binary turns into "terminal closed" with no explanation.
func TestShellPathExists(t *testing.T) {
	shell := shellPath()
	if shell == "" {
		t.Fatal("no shell resolved")
	}
	if info, err := os.Stat(shell); err != nil || info.IsDir() {
		t.Fatalf("shell %q is not runnable: %v", shell, err)
	}
}

func TestShortID(t *testing.T) {
	if got := shortID("0123456789abcdef"); got != "01234567" {
		t.Fatalf("shortID = %q", got)
	}
	if got := shortID("abc"); got != "abc" {
		t.Fatalf("shortID = %q", got)
	}
}
