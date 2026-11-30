package main

// JSON-RPC 2.0 plumbing, copied from Komari's `protocol/v2`.
//
// The agent speaks one protocol to the panel over two carriers: a WebSocket
// (reports and server-to-agent commands push down it) and POST (the fallback
// when no socket can be held). Command output is posted back on its own HTTP
// request rather than on the socket, so a socket that dies mid-command cannot
// swallow a result that already ran.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

// rpcVersion is the only JSON-RPC version that exists.
const rpcVersion = "2.0"

// Methods, named exactly as the panel names them.
const (
	methodReport     = "agent.report"
	methodPull       = "agent.pull"
	methodTaskResult = "agent.taskResult"
	methodFileResult = "agent.file.result"

	// Server-to-agent methods.
	methodExec            = "agent.exec"
	methodPing            = "agent.ping"
	methodFile            = "agent.file"
	methodTerminalRequest = "agent.terminal.request"
	methodSwitchVersion   = "agent.switchVersion"
)

// rpcRequest is one JSON-RPC message in either direction. ID stays raw so a
// numeric or string id is echoed back unchanged.
type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
	ID      json.RawMessage `json:"id,omitempty"`
}

// rpcError is the error member of a response.
type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// rpcResponse is a reply to a request the agent made.
type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

// event is one server-to-agent command: pushed down the socket, or handed back
// by a POST report / pull.
type event struct {
	ID     string         `json:"id"`
	Method string         `json:"method"`
	Params map[string]any `json:"params"`
}

// eventResult is the `result` of a report or pull reply.
type eventResult struct {
	Events []event `json:"events"`
}

// seenEvents deduplicates work that was delivered twice: the panel queues a
// command when no socket is up, and a reconnect can hand the same id back.
// Ids expire because the panel's own queue does.
var seenEvents = struct {
	sync.Mutex
	at map[string]time.Time
}{at: make(map[string]time.Time)}

const (
	seenTTL   = 10 * time.Minute
	seenLimit = 4096
)

// firstSeen reports whether this event id is new, recording it when it is.
// An empty id (a live socket push) is always new: it was not retried.
func firstSeen(id string) bool {
	if id == "" {
		return true
	}
	seenEvents.Lock()
	defer seenEvents.Unlock()
	now := time.Now()
	for key, at := range seenEvents.at {
		if now.Sub(at) > seenTTL {
			delete(seenEvents.at, key)
		}
	}
	if _, ok := seenEvents.at[id]; ok {
		return false
	}
	for len(seenEvents.at) >= seenLimit {
		var oldestKey string
		var oldest time.Time
		for key, at := range seenEvents.at {
			if oldestKey == "" || at.Before(oldest) {
				oldestKey, oldest = key, at
			}
		}
		delete(seenEvents.at, oldestKey)
	}
	seenEvents.at[id] = now
	return true
}

// rpcPath is the agent-plane endpoint: POST for one exchange, GET to upgrade.
const rpcPath = "/auth/dsh-probe/rpc"

// postRPC sends one JSON-RPC message over POST and returns the parsed reply.
//
// A notification (no id) is answered 204, which is not an error: the panel
// deliberately says nothing when there is nothing to say.
func (a *agent) postRPC(client *http.Client, payload any) (*rpcResponse, int, error) {
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, 0, err
	}
	request, err := http.NewRequest(http.MethodPost, a.server+rpcPath, bytes.NewReader(body))
	if err != nil {
		return nil, 0, err
	}
	request.Header.Set("content-type", "application/json")
	request.Header.Set("x-probe-token", a.token)
	request.Header.Set("x-probe-name", a.name)

	response, err := client.Do(request)
	if err != nil {
		return nil, 0, err
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, 4*1024*1024))
	if err != nil {
		return nil, response.StatusCode, err
	}
	if response.StatusCode == http.StatusNoContent {
		return nil, response.StatusCode, nil
	}
	if response.StatusCode != http.StatusOK {
		return nil, response.StatusCode, fmt.Errorf("HTTP %d %s", response.StatusCode, truncate(string(raw), 200))
	}
	var reply rpcResponse
	if err := json.Unmarshal(raw, &reply); err != nil {
		return nil, response.StatusCode, fmt.Errorf("bad rpc reply: %w", err)
	}
	if reply.Error != nil {
		return &reply, response.StatusCode, fmt.Errorf("rpc error %d: %s", reply.Error.Code, reply.Error.Message)
	}
	return &reply, response.StatusCode, nil
}

// notification builds a JSON-RPC notification: no id, no reply.
func notification(method string, params any) map[string]any {
	return map[string]any{"jsonrpc": rpcVersion, "method": method, "params": params}
}

// request builds a JSON-RPC request with an id.
func request(id string, method string, params any) map[string]any {
	return map[string]any{"jsonrpc": rpcVersion, "id": id, "method": method, "params": params}
}

// reportMessage wraps one report as the `agent.report` notification.
func reportMessage(payload report) map[string]any {
	return notification(methodReport, map[string]any{"report": payload})
}

// resultsOf pulls the events out of a report or pull reply.
func resultsOf(reply *rpcResponse) []event {
	if reply == nil || len(reply.Result) == 0 {
		return nil
	}
	var result eventResult
	if err := json.Unmarshal(reply.Result, &result); err != nil {
		return nil
	}
	return result.Events
}
