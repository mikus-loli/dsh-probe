package main

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// An idle terminal must survive its own keepalive.
//
// The ping used to inherit the write deadline left by the last data write: that
// deadline is absolute and stays on the connection, so thirty seconds of silence
// turned the ping into an instant `i/o timeout` and the session "ended" every
// heartbeat. This test drives several intervals against a silent server with a
// short deadline, which is exactly the shape that used to fail.
func TestTerminalSurvivesIdleHeartbeats(t *testing.T) {
	upgrader := websocket.Upgrader{}
	closed := make(chan struct{})
	sawPing := make(chan struct{}, 16)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer conn.Close()
		// A silent-but-healthy panel: read frames and answer pings, send nothing.
		conn.SetPingHandler(func(data string) error {
			select {
			case sawPing <- struct{}{}:
			default:
			}
			return conn.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(time.Second))
		})
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				close(closed)
				return
			}
		}
	}))
	defer server.Close()

	// Compress the heartbeat so the test is quick, and make the write deadline
	// short enough that a stale one is fatal — the original bug in miniature.
	originalInterval := terminalPingInterval
	originalWrite := terminalWriteWait
	// The heartbeat must outlive the write timeout: a ping that inherits the
	// deadline of a much earlier write is exactly the bug.
	terminalPingInterval = 120 * time.Millisecond
	terminalWriteWait = 60 * time.Millisecond
	defer func() {
		terminalPingInterval = originalInterval
		terminalWriteWait = originalWrite
	}()

	agentServer = server.URL
	agentToken = "secret"
	done := make(chan struct{})
	go func() {
		startTerminal("idle-heartbeat")
		close(done)
	}()

	// Four heartbeat intervals of silence.
	deadline := time.After(2 * time.Second)
	pings := 0
	for pings < 3 {
		select {
		case <-sawPing:
			pings++
		case <-deadline:
			t.Fatalf("only %d heartbeat(s) in 2s: the session died while idle", pings)
		}
	}

	// The shell must still be alive: a ping that "succeeds" after the socket has
	// silently failed would also pass the loop above.
	terminalMu.Lock()
	_, alive := terminalSessions["idle-heartbeat"]
	terminalMu.Unlock()
	if !alive {
		t.Fatal("the session was destroyed while idle")
	}
	stopAllTerminals()
	_ = bytes.MinRead
}
