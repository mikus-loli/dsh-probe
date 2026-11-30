package main

import (
	"encoding/json"
	"testing"
	"time"
)

// A server-to-agent notification is what the panel pushes down the socket. The
// shape is fixed by host/rpc.js (`{jsonrpc, method, params}` with no id), so a
// change on either side must fail here first.
func TestNotificationDecodes(t *testing.T) {
	raw := []byte(`{"jsonrpc":"2.0","method":"agent.exec","params":{"eventId":"abc","command":"echo hi"}}`)
	var message rpcRequest
	if err := json.Unmarshal(raw, &message); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if message.JSONRPC != rpcVersion {
		t.Fatalf("jsonrpc = %q, want %q", message.JSONRPC, rpcVersion)
	}
	if message.Method != methodExec {
		t.Fatalf("method = %q, want %q", message.Method, methodExec)
	}
	var params map[string]any
	if err := json.Unmarshal(message.Params, &params); err != nil {
		t.Fatalf("params: %v", err)
	}
	if params["eventId"] != "abc" || params["command"] != "echo hi" {
		t.Fatalf("params = %v", params)
	}
}

// A report travels as a notification whose params wrap the report document, so
// the panel's `params.report` read must find every field.
func TestReportMessageShape(t *testing.T) {
	message := reportMessage(report{V: 1, Hostname: "web-1", CPU: 12.5, AckEventIDs: []string{"e1"}})
	if message["jsonrpc"] != rpcVersion {
		t.Fatalf("jsonrpc = %v", message["jsonrpc"])
	}
	if message["method"] != methodReport {
		t.Fatalf("method = %v", message["method"])
	}
	if _, hasID := message["id"]; hasID {
		t.Fatal("a report is a notification and must not carry an id")
	}
	encoded, err := json.Marshal(message)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded struct {
		Params struct {
			Report struct {
				Hostname string   `json:"hostname"`
				CPU      float64  `json:"cpu"`
				Ack      []string `json:"ackEventIds"`
			} `json:"report"`
		} `json:"params"`
	}
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if decoded.Params.Report.Hostname != "web-1" || decoded.Params.Report.CPU != 12.5 {
		t.Fatalf("report = %+v", decoded.Params.Report)
	}
	if len(decoded.Params.Report.Ack) != 1 || decoded.Params.Report.Ack[0] != "e1" {
		t.Fatalf("acks = %v", decoded.Params.Report.Ack)
	}
}

// Results are posted as notifications, and the panel settles a command by
// `eventId` / a file request by `requestId`.
func TestResultNotificationShape(t *testing.T) {
	encoded, err := json.Marshal(notification(methodTaskResult, execResult{
		EventID: "abc", OK: true, Code: 0, Stdout: "hi\n", Stderr: "",
	}))
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded struct {
		Method string         `json:"method"`
		Params map[string]any `json:"params"`
	}
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if decoded.Method != methodTaskResult {
		t.Fatalf("method = %q", decoded.Method)
	}
	if decoded.Params["eventId"] != "abc" || decoded.Params["ok"] != true {
		t.Fatalf("params = %v", decoded.Params)
	}

	encoded, err = json.Marshal(notification(methodFileResult, fileResult{RequestID: "r1", OK: false, Error: "nope"}))
	if err != nil {
		t.Fatalf("marshal file: %v", err)
	}
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("decode file: %v", err)
	}
	if decoded.Method != methodFileResult || decoded.Params["requestId"] != "r1" {
		t.Fatalf("file result = %v", decoded.Params)
	}
}

// A pull reply carries the queued events under `result.events`.
func TestResultsOf(t *testing.T) {
	reply := &rpcResponse{Result: json.RawMessage(`{"events":[{"id":"e1","method":"agent.file","params":{"requestId":"r1"}}]}`)}
	events := resultsOf(reply)
	if len(events) != 1 || events[0].ID != "e1" || events[0].Method != methodFile {
		t.Fatalf("events = %+v", events)
	}
	if resultsOf(nil) != nil {
		t.Fatal("a nil reply has no events")
	}
}

// Delivery is at-least-once: the panel re-hands queued work after a reconnect,
// and the agent must not run it twice.
func TestFirstSeenDedupes(t *testing.T) {
	seenEvents.Lock()
	seenEvents.at = make(map[string]time.Time)
	seenEvents.Unlock()

	if !firstSeen("e1") {
		t.Fatal("first delivery must be accepted")
	}
	if firstSeen("e1") {
		t.Fatal("a repeat must be dropped")
	}
	if !firstSeen("") {
		t.Fatal("an empty id (live socket push) must not be deduplicated")
	}
	if !firstSeen("e2") {
		t.Fatal("a different id must be accepted")
	}
}
