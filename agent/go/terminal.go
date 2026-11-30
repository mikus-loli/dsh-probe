package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"
)

// Set once in main so background workers can reach the panel.
var (
	agentServer string
	agentToken  string
)

// terminalPath is the agent half of a terminal session.
const terminalPath = "/auth/dsh-probe/terminal"

// terminalWait matches the panel's long-poll hold time.
const terminalWait = 15 * time.Second

// terminalSessions tracks running shells so a closed session cannot leak one.
var (
	terminalMu       sync.Mutex
	terminalSessions = map[string]chan struct{}{}
)

// startTerminal spawns a shell for one session and pumps it through the panel.
//
// The agent cannot be dialled, so the pump is two long polls per cycle: ask the
// panel for input (it holds the request open until the operator types or the wait
// expires) and post back whatever the shell printed since the last cycle. A 15s
// wait means an idle session costs four requests a minute.
func startTerminal(sessionID, shell string) {
	if sessionID == "" {
		return
	}
	terminalMu.Lock()
	if _, exists := terminalSessions[sessionID]; exists {
		terminalMu.Unlock()
		return
	}
	stop := make(chan struct{})
	terminalSessions[sessionID] = stop
	terminalMu.Unlock()

	go func() {
		defer func() {
			terminalMu.Lock()
			delete(terminalSessions, sessionID)
			terminalMu.Unlock()
		}()
		if shell == "" {
			shell = "/bin/sh"
		}

		cmd := exec.Command(shell)
		cmd.Env = append(os.Environ(), "TERM=xterm-256color")
		stdin, err := cmd.StdinPipe()
		if err != nil {
			logTerminal(sessionID, "failed to open stdin: "+err.Error())
			return
		}
		output := &lineBuffer{}
		cmd.Stdout = output
		cmd.Stderr = output
		if err := cmd.Start(); err != nil {
			logTerminal(sessionID, "failed to start shell: "+err.Error())
			return
		}

		closeSession := func() {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
		defer closeSession()

		// Without a PTY the shell prints no prompt, so say hello explicitly —
		// otherwise the pane looks hung until the operator types something.
		postTerminal(sessionID, fmt.Sprintf("\r\n# connected to %s — line-oriented shell (no PTY)\r\n", readHostname()), false)

		// The shell outlives the poll loop only if the panel stops answering.
		done := make(chan struct{})
		go func() {
			_ = cmd.Wait()
			close(done)
		}()

		for {
			select {
			case <-stop:
				return
			case <-done:
				postTerminal(sessionID, output.take(), true)
				return
			default:
			}

			// Flush whatever the shell produced while we were waiting.
			if chunk := output.take(); chunk != "" {
				postTerminal(sessionID, chunk, false)
			}

			input, closed, err := pollTerminalInput(sessionID)
			if err != nil {
				// A transient failure should not kill the shell; report and retry.
				time.Sleep(2 * time.Second)
				continue
			}
			if closed {
				return
			}
			if input != "" {
				if _, err := io.WriteString(stdin, input); err != nil {
					postTerminal(sessionID, output.take(), true)
					return
				}
				// Give the shell a moment to answer, then return the output in the
				// same cycle: waiting for the next long poll would add up to 15s of
				// latency to every command.
				time.Sleep(180 * time.Millisecond)
				if chunk := output.take(); chunk != "" {
					postTerminal(sessionID, chunk, false)
				}
			}
		}
	}()
}

// stopAllTerminals ends every session, called on shutdown.
func stopAllTerminals() {
	terminalMu.Lock()
	defer terminalMu.Unlock()
	for id, stop := range terminalSessions {
		close(stop)
		delete(terminalSessions, id)
	}
}

// pollTerminalInput performs one long poll for operator input.
func pollTerminalInput(sessionID string) (input string, closed bool, err error) {
	endpoint := fmt.Sprintf("%s%s/%s", agentServer, terminalPath, url.PathEscape(sessionID))
	request, err := http.NewRequest(http.MethodGet, endpoint, nil)
	if err != nil {
		return "", false, err
	}
	request.Header.Set("x-probe-token", agentToken)

	client := &http.Client{Timeout: terminalWait + 10*time.Second}
	response, err := client.Do(request)
	if err != nil {
		return "", false, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", false, fmt.Errorf("terminal poll: HTTP %d", response.StatusCode)
	}
	var body struct {
		Input  string `json:"input"`
		Closed bool   `json:"closed"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 64*1024)).Decode(&body); err != nil {
		return "", false, err
	}
	return body.Input, body.Closed, nil
}

// postTerminal sends accumulated output back to the panel.
func postTerminal(sessionID, output string, closed bool) {
	if output == "" && !closed {
		return
	}
	endpoint := fmt.Sprintf("%s%s/%s", agentServer, terminalPath, url.PathEscape(sessionID))
	payload, err := json.Marshal(map[string]any{"output": output, "closed": closed})
	if err != nil {
		return
	}
	request, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(payload))
	if err != nil {
		return
	}
	request.Header.Set("content-type", "application/json")
	request.Header.Set("x-probe-token", agentToken)
	client := &http.Client{Timeout: 10 * time.Second}
	if response, err := client.Do(request); err == nil {
		response.Body.Close()
	}
}

// logTerminal surfaces a session failure in the shell's own output.
func logTerminal(sessionID, message string) {
	postTerminal(sessionID, "\r\n"+message+"\r\n", true)
}

// lineBuffer collects shell output until the pump drains it.
type lineBuffer struct {
	mu   sync.Mutex
	data strings.Builder
}

func (b *lineBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	// Cap one burst: a `yes` loop would otherwise grow this without bound.
	if b.data.Len() < 256*1024 {
		b.data.Write(p)
	}
	return len(p), nil
}

func (b *lineBuffer) take() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := b.data.String()
	b.data.Reset()
	return out
}
