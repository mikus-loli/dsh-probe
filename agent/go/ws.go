package main

// The WebSocket carrier, copied from Komari's `server/websocket.go` +
// `ws/safaConn.go`.
//
// The agent dials out and holds one socket; the panel pushes work down it as
// JSON-RPC notifications. Reading and writing happen on different goroutines, so
// writes are serialised — gorilla's connections allow one concurrent writer only.

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	// How long to wait for a pong (or any frame) before calling the socket dead.
	readDeadline = 75 * time.Second
	// How often the agent pings; the panel pings too, so a half-open socket is
	// noticed by whichever end is still running.
	heartbeatInterval = 30 * time.Second
)

// safeConn serialises writes on one socket.
type safeConn struct {
	mu   sync.Mutex
	conn *websocket.Conn
}

func newSafeConn(conn *websocket.Conn) *safeConn {
	return &safeConn{conn: conn}
}

func (c *safeConn) writeJSON(value any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn.WriteJSON(value)
}

func (c *safeConn) writePing() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn.WriteMessage(websocket.PingMessage, nil)
}

func (c *safeConn) close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	_ = c.conn.Close()
}

func (c *safeConn) readMessage() ([]byte, error) {
	_, raw, err := c.conn.ReadMessage()
	return raw, err
}

// wsEndpoint turns the panel address into the socket URL.
//
// The token rides in the query string rather than a header: browsers cannot set
// headers on a WebSocket handshake, and Komari uses the same form, so anything
// that speaks this protocol already understands it.
func (a *agent) wsEndpoint() (string, error) {
	parsed, err := url.Parse(a.server)
	if err != nil {
		return "", err
	}
	switch parsed.Scheme {
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	default:
		return "", fmt.Errorf("unsupported scheme %q", parsed.Scheme)
	}
	parsed.Path = rpcPath
	return parsed.String(), nil
}

// dial opens one socket.
func (a *agent) dial() (*safeConn, error) {
	endpoint, err := a.wsEndpoint()
	if err != nil {
		return nil, err
	}
	dialer := &websocket.Dialer{
		HandshakeTimeout: 15 * time.Second,
		Proxy:            http.ProxyFromEnvironment,
		NetDialContext: (&net.Dialer{
			Timeout:   15 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
	}
	if env("DSPROBE_INSECURE", "") == "1" {
		dialer.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	// The token travels in a header, never in the URL: a query string is copied
	// into proxy access logs and crash reports, and this token is a credential
	// for the whole host.
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+a.token)
	headers.Set("X-Probe-Name", a.name)
	conn, response, err := dialer.Dial(endpoint, headers)
	if err != nil {
		if response != nil {
			_ = response.Body.Close()
			if response.StatusCode != http.StatusSwitchingProtocols {
				return nil, fmt.Errorf("handshake rejected: %s", response.Status)
			}
		}
		return nil, err
	}
	_ = conn.SetReadDeadline(time.Now().Add(readDeadline))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(readDeadline))
	})
	return newSafeConn(conn), nil
}

// readLoop dispatches whatever the panel sends until the socket fails.
//
// Commands run in their own goroutine so a slow shell command cannot stall
// reports; the panel's dedup ids make the at-least-once delivery safe.
func (a *agent) readLoop(conn *safeConn, done chan<- struct{}) {
	defer close(done)
	for {
		raw, err := conn.readMessage()
		if err != nil {
			return
		}
		_ = conn.conn.SetReadDeadline(time.Now().Add(readDeadline))
		var message rpcRequest
		if err := json.Unmarshal(raw, &message); err != nil {
			continue
		}
		if message.JSONRPC != rpcVersion {
			continue
		}
		var params map[string]any
		if len(message.Params) > 0 {
			if err := json.Unmarshal(message.Params, &params); err != nil {
				continue
			}
		}
		go a.handleEvent(event{ID: "", Method: message.Method, Params: params})
	}
}

// connect dials with retries and starts the reader.
//
// Returns nil when every attempt in the window failed; the caller then falls
// back to POST, which is how a machine behind a proxy that cannot carry an
// upgrade still reports.
func (a *agent) connect() (*safeConn, chan struct{}) {
	for attempt := 0; attempt <= a.maxRetries; attempt++ {
		if attempt > 0 {
			time.Sleep(a.reconnectInterval)
		}
		conn, err := a.dial()
		if err != nil {
			fmt.Fprintf(os.Stderr, "dsh-probe-agent: websocket connect failed (%d/%d): %v\n", attempt+1, a.maxRetries+1, err)
			continue
		}
		fmt.Printf("dsh-probe-agent: websocket connected\n")
		done := make(chan struct{})
		go a.readLoop(conn, done)
		return conn, done
	}
	return nil, nil
}

// sendReport pushes one report down the socket.
func (a *agent) sendReport(conn *safeConn) error {
	payload := a.sample()
	return conn.writeJSON(reportMessage(payload))
}

// postReport is the fallback: one report as a request, whose reply carries the
// work the panel queued while no socket was up.
func (a *agent) postReport(client *http.Client) {
	reply, _, err := a.postRPC(client, request(fmt.Sprintf("report-%d", time.Now().UnixNano()), methodReport, map[string]any{
		"report": a.sample(),
	}))
	if err != nil {
		a.noteFailure(err)
		return
	}
	a.noteSuccess()
	a.handleEvents(resultsOf(reply))
}

// pullLoop holds `agent.pull` open so a queued command is delivered promptly
// rather than on the next report.
func (a *agent) pullLoop(stop <-chan struct{}, client *http.Client) {
	for {
		select {
		case <-stop:
			return
		default:
		}
		reply, _, err := a.postRPC(client, request(fmt.Sprintf("pull-%d", time.Now().UnixNano()), methodPull, map[string]any{
			"ackEventIds": a.takeAck(),
		}))
		if err != nil {
			select {
			case <-stop:
				return
			case <-time.After(a.reconnectInterval):
			}
			continue
		}
		a.handleEvents(resultsOf(reply))
	}
}

// postResult sends one command or file result back to the panel.
//
// Results never ride the socket: Komari posts them independently so the output of
// a command that already ran survives a broken connection.
func (a *agent) postResult(method string, params any) {
	client := &http.Client{Timeout: 15 * time.Second}
	if _, _, err := a.postRPC(client, notification(method, params)); err != nil {
		fmt.Fprintf(os.Stderr, "dsh-probe-agent: %s upload failed: %v\n", method, err)
	}
}
