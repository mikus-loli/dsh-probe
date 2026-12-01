package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The banner is what tells whoever lands on this box that it can be driven
// remotely. Komari writes /etc/motd for the same reason; these tests keep the
// block recognisable so it can be removed without eating an admin's own text.
func TestWarningBlockIsMarked(t *testing.T) {
	block := warningBlock("http://dsh.example.com:3080", "3")
	if !strings.Contains(block, motdStart) || !strings.Contains(block, motdEnd) {
		t.Fatalf("block is not marked:\n%s", block)
	}
	// The account is whatever the agent runs as, so the test must not assume
	// root: CI runs this as `runner`, and the point of the line is that it names
	// the real account, not a fixed one.
	for _, want := range []string{"dsh.example.com:3080", currentUser(), "dsh-probe-agent", "DSPROBE_DISABLE_REMOTE=1"} {
		if !strings.Contains(block, want) {
			t.Fatalf("block does not mention %q:\n%s", want, block)
		}
	}
}

func TestRemoveWarningBlockKeepsForeignText(t *testing.T) {
	original := "Welcome to Debian\n"
	withBlock := original + warningBlock("http://panel:3080", "3")
	if got := removeWarningBlock(withBlock); got != original {
		t.Fatalf("removal = %q, want %q", got, original)
	}
	// Idempotent, and a file without a block is untouched.
	if got := removeWarningBlock(original); got != original {
		t.Fatalf("clean text changed: %q", got)
	}
}

func TestInstallAndRestoreWarning(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "motd")
	// installRemoteWarning writes /etc/motd, so drive the helpers directly with
	// a temp path: the file handling is what matters, not the location.
	original := "Debian GNU/Linux\n"
	if err := os.WriteFile(path, []byte(original), 0o644); err != nil {
		t.Fatal(err)
	}

	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	next := string(body) + warningBlock("http://panel:3080", "3")
	if err := os.WriteFile(path, []byte(next), 0o644); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(after), motdStart) {
		t.Fatal("the block was not written")
	}
	restored := removeWarningBlock(string(after))
	if restored != original {
		t.Fatalf("restore = %q, want %q", restored, original)
	}
}

// A host without a panel URL still gets a readable warning rather than "://".
func TestPanelHostFallsBack(t *testing.T) {
	if got := panelHost(""); got == "" || strings.Contains(got, "://") {
		t.Fatalf("panelHost(\"\") = %q", got)
	}
	if got := panelHost("https://dsh.example.com"); got != "dsh.example.com" {
		t.Fatalf("panelHost = %q", got)
	}
}

// The switch must refuse exactly the three remote-control methods and leave
// reporting, latency probes and self-upgrade alone.
func TestRemoteControlSwitch(t *testing.T) {
	original := remoteDisabled
	defer func() { remoteDisabled = original }()

	remoteDisabled = false
	for _, method := range []string{methodExec, methodFile, methodTerminalRequest, methodPing, methodSwitchVersion} {
		if !remoteControlAllowed(method) {
			t.Fatalf("%s was refused while remote control is enabled", method)
		}
	}

	remoteDisabled = true
	for _, method := range []string{methodExec, methodFile, methodTerminalRequest} {
		if remoteControlAllowed(method) {
			t.Fatalf("%s was allowed while remote control is disabled", method)
		}
	}
	for _, method := range []string{methodPing, methodSwitchVersion, methodReport} {
		if !remoteControlAllowed(method) {
			t.Fatalf("%s must keep working: monitoring is not remote control", method)
		}
	}
}
