package main

// The terminal channel, copied from Komari's `terminal/` package.
//
// One session is one PTY and one dedicated WebSocket: the panel asks for a
// session over the control socket (`agent.terminal.request`), the agent dials
// the terminal socket itself, and from then on the two ends exchange bytes in
// binary frames and control JSON in text frames. Terminal traffic never shares
// the reporting socket, so a `yes` loop cannot delay a report.
//
// A PTY is what makes this a real terminal: `vim`, `top`, colours and the shell
// prompt all work, which a line-oriented pipe cannot do.

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/gorilla/websocket"
)

const (
	// terminalRetention is how long a PTY survives its socket dropping, so a
	// network blip does not kill a running build.
	terminalRetention = 5 * time.Minute
)

// terminalWriteWait bounds one frame write. A variable so a test can make the
// deadline shorter than the heartbeat, which is the shape of the bug it guards.
var terminalWriteWait = 10 * time.Second

// terminalPingInterval is the keepalive on the terminal socket. A variable so a
// test can drive several heartbeat cycles without waiting 30s each.
var terminalPingInterval = 30 * time.Second

// terminalPath is the agent half of a terminal session.
const terminalPath = "/auth/dsh-probe/terminal"

// Set once in main so background workers can reach the panel.
var (
	agentServer string
	agentToken  string
)

// controlMessage is the JSON half of the terminal protocol. Unknown types are
// ignored, which is the whole forward-compatibility contract.
type controlMessage struct {
	Type string `json:"type"`
	Cols int    `json:"cols,omitempty"`
	Rows int    `json:"rows,omitempty"`
}

const (
	controlReady     = "ready"
	controlResize    = "resize"
	controlTerminate = "terminate"
)

// terminalSessions keeps one live PTY per request id so a duplicate request
// cannot open a second shell.
var (
	terminalMu       sync.Mutex
	terminalSessions = map[string]struct{}{}
)

// startTerminal opens a PTY for one request and pumps it until the shell ends.
func startTerminal(requestID string) {
	if requestID == "" {
		return
	}
	terminalMu.Lock()
	if _, exists := terminalSessions[requestID]; exists {
		terminalMu.Unlock()
		return
	}
	terminalSessions[requestID] = struct{}{}
	terminalMu.Unlock()
	defer func() {
		terminalMu.Lock()
		delete(terminalSessions, requestID)
		terminalMu.Unlock()
	}()

	shell := shellPath()
	cmd := exec.Command(shell)
	cmd.Env = append(os.Environ(),
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"LANG=C.UTF-8",
		"LC_ALL=C.UTF-8",
	)
	// StartWithSize gives the PTY a sane geometry before the browser reports its
	// own, so the first prompt is not one character wide.
	file, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: 80, Rows: 24})
	if err != nil {
		fmt.Fprintf(os.Stderr, "dsh-probe-agent: terminal: cannot start %s: %v\n", shell, err)
		return
	}

	session := &ptySession{id: requestID, file: file, cmd: cmd}
	// The reaper closes the PTY when the shell ends, which unblocks the reader
	// and tells the pump the session is over rather than merely disconnected.
	go func() {
		_ = cmd.Wait()
		session.exited.Store(true)
		_ = file.Close()
	}()

	fmt.Printf("dsh-probe-agent: terminal %s: %s started\n", shortID(requestID), shell)
	session.run()
	if !session.exited.Load() {
		// Still alive (socket lost for good): take the whole process group down.
		killGroup(cmd)
	}
	fmt.Printf("dsh-probe-agent: terminal %s: closed\n", shortID(requestID))
}

// ptySession is one shell and the socket currently attached to it.
type ptySession struct {
	id     string
	file   *os.File
	cmd    *exec.Cmd
	exited atomic.Bool
	// terminated means the operator closed the session: the shell must go, not
	// wait out the retention window.
	terminated atomic.Bool
}

// run dials the panel and pumps until the shell exits.
//
// When the socket drops the shell is kept for terminalRetention and the dial is
// retried: the panel's session id stays valid, so the operator reattaches to the
// same shell instead of losing their work.
func (s *ptySession) run() {
	deadline := time.Now().Add(terminalRetention)
	attached := false
	for !s.exited.Load() && !s.terminated.Load() && time.Now().Before(deadline) {
		conn, err := s.dial()
		if err != nil {
			if !attached {
				fmt.Fprintf(os.Stderr, "dsh-probe-agent: terminal %s: connect failed: %v\n", shortID(s.id), err)
				return
			}
			time.Sleep(2 * time.Second)
			continue
		}
		attached = true
		reason := s.pump(conn)
		_ = conn.Close()
		if s.exited.Load() || s.terminated.Load() {
			return
		}
		fmt.Printf("dsh-probe-agent: terminal %s: socket ended (%s)\n", shortID(s.id), reason)
		deadline = time.Now().Add(terminalRetention)
		fmt.Printf("dsh-probe-agent: terminal %s: detached, keeping the shell for %s\n", shortID(s.id), terminalRetention)
		time.Sleep(2 * time.Second)
	}
}

// dial opens the terminal socket for this session.
func (s *ptySession) dial() (*websocket.Conn, error) {
	parsed, err := url.Parse(agentServer)
	if err != nil {
		return nil, err
	}
	switch parsed.Scheme {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	default:
		return nil, fmt.Errorf("unsupported scheme %q", parsed.Scheme)
	}
	parsed.Path = terminalPath
	query := parsed.Query()
	// The session id is not a secret; the token is, so it rides in a header and
	// stays out of access logs.
	query.Set("id", s.id)
	parsed.RawQuery = query.Encode()

	dialer := &websocket.Dialer{
		HandshakeTimeout: 15 * time.Second,
		Proxy:            http.ProxyFromEnvironment,
		NetDialContext:   (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
	}
	if env("DSPROBE_INSECURE", "") == "1" {
		dialer.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+agentToken)
	conn, response, err := dialer.Dial(parsed.String(), headers)
	if err != nil {
		if response != nil {
			_ = response.Body.Close()
			return nil, fmt.Errorf("%s", response.Status)
		}
		return nil, err
	}
	return conn, nil
}

// pump copies bytes both ways until the socket or the shell ends.
//
// The returned string is why it stopped, for the log: "closed" is the panel, and
// anything else is a read or write failure worth seeing.
func (s *ptySession) pump(conn *websocket.Conn) string {
	var writeMu sync.Mutex
	write := func(kind int, data []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(terminalWriteWait))
		return conn.WriteMessage(kind, data)
	}

	// Tell the browser the shell is live; the panel forwards this to the page.
	_ = write(websocket.TextMessage, mustJSON(controlMessage{Type: controlReady}))

	done := make(chan struct{})
	var once sync.Once
	var reason string
	var reasonMu sync.Mutex
	finish := func(why string) {
		reasonMu.Lock()
		if reason == "" {
			reason = why
		}
		reasonMu.Unlock()
		once.Do(func() { close(done) })
	}

	// PTY -> socket.
	go func() {
		buffer := make([]byte, 32*1024)
		for {
			read, err := s.file.Read(buffer)
			if read > 0 {
				if writeErr := write(websocket.BinaryMessage, buffer[:read]); writeErr != nil {
					finish("pty->socket: " + writeErr.Error())
					return
				}
			}
			if err != nil {
				finish("pty read: " + err.Error())
				return
			}
		}
	}()

	// Keepalive.
	go func() {
		ticker := time.NewTicker(terminalPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				// Refresh the deadline: it is absolute and persists on the
				// connection, so the one left by the last data write has long
				// expired by the time an idle session pings.
				writeMu.Lock()
				_ = conn.SetWriteDeadline(time.Now().Add(terminalWriteWait))
				err := conn.WriteMessage(websocket.PingMessage, nil)
				writeMu.Unlock()
				if err != nil {
					finish("ping: " + err.Error())
					return
				}
			}
		}
	}()

	// socket -> PTY.
	go func() {
		defer func() { finish("socket closed by peer") }()
		for {
			kind, data, err := conn.ReadMessage()
			if err != nil {
				finish("read: " + err.Error())
				return
			}
			if kind == websocket.BinaryMessage {
				if _, writeErr := s.file.Write(data); writeErr != nil {
					return
				}
				continue
			}
			var control controlMessage
			if json.Unmarshal(data, &control) != nil {
				continue
			}
			switch control.Type {
			case controlResize:
				if control.Cols > 0 && control.Rows > 0 {
					_ = pty.Setsize(s.file, &pty.Winsize{Cols: uint16(control.Cols), Rows: uint16(control.Rows)})
				}
			case controlTerminate:
				// The operator closed the terminal: kill the shell instead of
				// keeping it for a reattach nobody is waiting for.
				s.terminated.Store(true)
				finish("terminate from panel")
				return
			}
		}
	}()

	<-done
	reasonMu.Lock()
	why := reason
	reasonMu.Unlock()
	if why == "" {
		why = "closed"
	}
	return why
}

// killGroup takes down the shell and everything it started.
func killGroup(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	// pty.Start puts the child in its own session, so its process group id is
	// its pid and a negative pid reaches every descendant.
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
}

// stopAllTerminals ends every session, called on shutdown.
func stopAllTerminals() {
	terminalMu.Lock()
	defer terminalMu.Unlock()
	terminalSessions = map[string]struct{}{}
}

// shellPath is the operator's login shell, with the same fallbacks Komari uses.
func shellPath() string {
	if shell := shellFromPasswd(); shell != "" {
		return shell
	}
	for _, candidate := range []string{"/bin/bash", "/usr/bin/bash", "/bin/sh"} {
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			return candidate
		}
	}
	return "/bin/sh"
}

// shellFromPasswd reads the current user's shell out of /etc/passwd.
func shellFromPasswd() string {
	raw, err := os.ReadFile("/etc/passwd")
	if err != nil {
		return ""
	}
	uid := fmt.Sprint(os.Getuid())
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Split(line, ":")
		if len(fields) < 7 || fields[2] != uid {
			continue
		}
		shell := strings.TrimSpace(fields[6])
		if shell == "" || strings.HasSuffix(shell, "nologin") || strings.HasSuffix(shell, "false") {
			return ""
		}
		if _, statErr := os.Stat(shell); statErr != nil {
			return ""
		}
		return shell
	}
	return ""
}

// shortID is the first eight characters of a session id, for log lines.
func shortID(id string) string {
	if len(id) <= 8 {
		return id
	}
	return id[:8]
}

// mustJSON marshals a control message; the values are small and fixed-shape.
func mustJSON(value any) []byte {
	raw, err := json.Marshal(value)
	if err != nil {
		return []byte("{}")
	}
	return raw
}
