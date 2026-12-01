package main

// Remote control: one switch, and a warning the operator cannot miss.
//
// Copied from Komari's `cmd/warn_linux.go` + `cmd/warning.go`. Upstream's agent
// can do everything a shell can — run commands, open a PTY, read and write files
// — and it runs as whichever user installed it. Two things follow:
//
//   - an operator must be able to turn that off without reinstalling, so
//     `DSPROBE_DISABLE_REMOTE=1` refuses every remote-control event while
//     metrics keep reporting (`--disable-web-ssh` upstream);
//   - anyone who lands on the box should be told, so the login banner carries a
//     warning naming the panel and the user the agent runs as. Komari writes
//     `/etc/motd`; the same file is used here, restored verbatim on shutdown.

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"os/user"
	"strings"
)

const (
	/** Banner marker: a block we wrote can be recognised and removed. */
	motdStart = "# >>> dsh-probe-agent remote-control warning >>>"
	motdEnd   = "# <<< dsh-probe-agent remote-control warning <<<"

	/** The file the login banner is written to. */
	motdPath = "/etc/motd"
)

/** Whether remote control is refused for this agent. */
var remoteDisabled = false

/** Why a rejected remote-control event was rejected, for the panel. */
const remoteDisabledMessage = "Remote control is disabled on this agent (DSPROBE_DISABLE_REMOTE=1)."

// remoteControlAllowed reports whether an event may run.
//
// Only work that touches the machine counts: reporting, latency probes and
// version switches are the agent's own job and keep working, which is what makes
// the switch usable on a host that must still be monitored.
func remoteControlAllowed(method string) bool {
	if !remoteDisabled {
		return true
	}
	switch method {
	case methodExec, methodFile, methodTerminalRequest:
		return false
	default:
		return true
	}
}

// installRemoteWarning writes the banner block, returning a restore function.
//
// A missing or unwritable /etc/motd is not fatal: the warning is a courtesy and
// a container often has no motd at all.
func installRemoteWarning(server, interval string) func() {
	if remoteDisabled {
		return func() {}
	}
	original, readErr := os.ReadFile(motdPath)
	existed := readErr == nil
	body := original
	if existed {
		body = []byte(removeWarningBlock(string(original)))
	}

	block := warningBlock(server, interval)
	next := string(body)
	if next != "" && !strings.HasSuffix(next, "\n") {
		next += "\n"
	}
	next += block

	if err := os.WriteFile(motdPath, []byte(next), 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "dsh-probe-agent: could not write %s: %v\n", motdPath, err)
		return func() {}
	}
	fmt.Printf("dsh-probe-agent: remote control is enabled; warning written to %s\n", motdPath)

	return func() {
		if existed {
			_ = os.WriteFile(motdPath, original, 0o644)
			return
		}
		// The file did not exist before us: leave a marker-free empty file rather
		// than deleting something an admin may have created meanwhile.
		current, err := os.ReadFile(motdPath)
		if err == nil && strings.Contains(string(current), motdStart) {
			_ = os.WriteFile(motdPath, []byte(removeWarningBlock(string(current))), 0o644)
		}
	}
}

// removeWarningBlock strips a block this agent wrote, leaving the rest alone.
func removeWarningBlock(text string) string {
	for {
		start := strings.Index(text, motdStart)
		if start < 0 {
			return text
		}
		end := strings.Index(text, motdEnd)
		if end < 0 || end < start {
			return text
		}
		// The install adds one separating newline before the block; taking it
		// back keeps a restore byte-identical to the file we found.
		head := strings.TrimSuffix(text[:start], "\n")
		rest := text[end+len(motdEnd):]
		if head != "" && !strings.HasSuffix(head, "\n") {
			head += "\n"
		}
		text = head + strings.TrimPrefix(rest, "\n")
	}
}

// warningBlock renders the banner text.
//
// It names the panel and the account, because "remote control is on" without
// those two facts is not actionable: the reader needs to know who can get in and
// as whom.
func warningBlock(server, interval string) string {
	host := panelHost(server)
	runAs := currentUser()
	return fmt.Sprintf(`%s
[dsh-probe] Remote control is enabled on this device

%s can execute commands, open a terminal and read or modify files on this
device as %s. Metrics are reported every %ss.

If you did not install this agent, the device may have been accessed without
authorization: stop dsh-probe-agent and check it for signs of compromise.

Stop and disable:  systemctl disable --now dsh-probe-agent
Disable only the remote control (keep monitoring): set
DSPROBE_DISABLE_REMOTE=1 in /etc/dsh-probe/agent.env and restart the service.
%s
`, motdStart, host, runAs, interval, motdEnd)
}

// panelHost reduces the configured server to the host a reader recognises.
func panelHost(server string) string {
	if !strings.Contains(server, "://") {
		server = "//" + server
	}
	parsed, err := url.Parse(server)
	if err != nil || parsed.Host == "" {
		return "the configured DSH panel"
	}
	return parsed.Host
}

// currentUser is the account the agent runs as, which is the account an
// attacker would get.
func currentUser() string {
	if info, err := user.Current(); err == nil && info.Username != "" {
		return info.Username
	}
	if name := os.Getenv("USER"); name != "" {
		return name
	}
	return "the agent's user"
}

// startRemoteWarning installs the banner and returns its cleanup, for tests to
// drive the same path the daemon uses.
func startRemoteWarning(ctx context.Context) func() {
	if ctx.Err() != nil {
		return func() {}
	}
	return installRemoteWarning(agentServer, env("DSPROBE_INTERVAL", "3"))
}
