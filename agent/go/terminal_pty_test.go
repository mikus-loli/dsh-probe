package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// The terminal is only worth having if it really is a PTY: this drives the whole
// agent half against a stand-in panel — dial, resize, type a command, read the
// output back — so a regression in the byte pump fails the build instead of the
// operator's shell.
func TestTerminalBridgesPTYOverWebSocket(t *testing.T) {
	upgrader := websocket.Upgrader{}
	output := make(chan []byte, 256)
	finished := make(chan struct{})

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != terminalPath {
			http.NotFound(w, r)
			return
		}
		// The token is a header now: a URL is logged by every proxy on the path.
		if r.Header.Get("Authorization") != "Bearer secret" || r.URL.Query().Get("id") != "session-1" {
			http.Error(w, "bad request", http.StatusUnauthorized)
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()

		// The browser's first acts: size the shell, then type a command.
		_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"resize","cols":100,"rows":30}`))
		time.Sleep(150 * time.Millisecond)
		_ = conn.WriteMessage(websocket.BinaryMessage, []byte("echo PTY-OK\r"))

		for {
			kind, data, err := conn.ReadMessage()
			if err != nil {
				return
			}
			if kind != websocket.BinaryMessage {
				continue
			}
			select {
			case output <- data:
			default:
			}
			if bytes.Contains(data, []byte("PTY-OK")) {
				// The shell echoed the command; end the session.
				_ = conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"terminate"}`))
				close(finished)
				return
			}
		}
	}))
	defer server.Close()

	agentServer = server.URL
	agentToken = "secret"
	go startTerminal("session-1")

	deadline := time.After(15 * time.Second)
	var seen bytes.Buffer
	for {
		select {
		case chunk := <-output:
			seen.Write(chunk)
			if strings.Contains(seen.String(), "PTY-OK") {
				select {
				case <-finished:
				case <-time.After(5 * time.Second):
					t.Fatal("the session did not end after terminate")
				}
				return
			}
		case <-deadline:
			t.Fatalf("no terminal output arrived; saw %q", seen.String())
		}
	}
}

// A second request for the same session must not open a second shell.
func TestTerminalSessionIsSingular(t *testing.T) {
	terminalMu.Lock()
	terminalSessions["dup"] = struct{}{}
	terminalMu.Unlock()
	defer func() {
		terminalMu.Lock()
		delete(terminalSessions, "dup")
		terminalMu.Unlock()
	}()

	done := make(chan struct{})
	go func() {
		startTerminal("dup")
		close(done)
	}()
	select {
	case <-done:
		// Returned immediately because the id was already live.
	case <-time.After(2 * time.Second):
		t.Fatal("a duplicate request opened a second session")
	}
}
