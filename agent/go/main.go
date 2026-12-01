// dsh-probe-agent reports Linux metrics to a DSH Probe panel.
//
// A single static binary with no runtime dependency: it reads the counters that
// already exist under /proc and /sys and speaks JSON-RPC 2.0 to the panel, over a
// WebSocket when one can be held and over POST when it cannot — the same two
// carriers Komari's agent uses. Installation and upgrades both come from GitHub
// releases, so a monitored machine only needs outbound HTTPS.
package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "--version" || os.Args[1] == "-v") {
		fmt.Printf("dsh-probe-agent %s\n", version)
		return
	}

	server := env("DSPROBE_SERVER", "")
	token := env("DSPROBE_TOKEN", "")
	if server == "" || token == "" {
		fmt.Fprintln(os.Stderr, "dsh-probe-agent: DSPROBE_SERVER and DSPROBE_TOKEN are required")
		os.Exit(2)
	}

	agentServer = strings.TrimRight(server, "/")
	agentToken = token
	// Komari's --disable-web-ssh, as an environment variable: metrics keep
	// flowing, every command / terminal / file request is refused.
	remoteDisabled = env("DSPROBE_DISABLE_REMOTE", "0") == "1"

	agent := &agent{
		server:            strings.TrimRight(server, "/"),
		token:             token,
		name:              env("DSPROBE_NAME", readHostname()),
		interval:          durationEnv("DSPROBE_INTERVAL", 3),
		disk:              env("DSPROBE_DISK", "/"),
		once:              env("DSPROBE_ONCE", "0") == "1",
		maxRetries:        intEnv("DSPROBE_MAX_RETRIES", 5),
		reconnectInterval: durationEnv("DSPROBE_RECONNECT", 5),
		client:            newHTTPClient(),
	}
	agent.run()
}

// agent holds everything one reporting loop needs.
type agent struct {
	server string
	token  string
	name   string
	// interval between reports.
	interval time.Duration
	disk     string
	// once sends a single report and exits (used by the installer's smoke test).
	once bool
	// maxRetries is how many failed handshakes in a row take the agent to POST.
	maxRetries int
	// reconnectInterval paces both socket retries and fallback reconnects.
	reconnectInterval time.Duration
	client            *http.Client

	mu          sync.Mutex
	prevCPU     cpuSample
	prevNet     network
	prevNetTime time.Time
	publicIP    string
	ipFetched   bool
	pending     []pingOut
	pendingAck  []string
	failures    int
}

// run holds the socket and reports on it, falling back to POST when no socket can
// be held. The shape is Komari's: a one-second ticker decides when to report, so
// a reconnect never waits for the (possibly long) reporting interval.
func (a *agent) run() {
	fmt.Printf("dsh-probe-agent %s reporting %s -> %s every %s\n", version, a.name, a.server+rpcPath, a.interval)

	// `--once` is the installer's smoke test: it must not touch /etc/motd.
	if a.once {
		a.postReport(a.client)
		if a.failures > 0 {
			os.Exit(1)
		}
		return
	}

	if remoteDisabled {
		fmt.Printf("dsh-probe-agent: remote control is disabled (DSPROBE_DISABLE_REMOTE=1)\n")
	} else {
		// Name the panel and the account in the login banner: an operator who
		// finds this machine should be able to tell who can get in, as whom.
		restore := startRemoteWarning(context.Background())
		defer restore()
	}

	var conn *safeConn
	var readDone chan struct{}
	nextReport := time.Now()

	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	heartbeat := time.NewTicker(heartbeatInterval)
	defer heartbeat.Stop()

	for {
		select {
		case <-tick.C:
			if conn == nil {
				conn, readDone = a.connect()
				if conn == nil {
					fmt.Printf("dsh-probe-agent: falling back to POST\n")
					conn, readDone = a.runPostFallback()
					if conn != nil {
						fmt.Printf("dsh-probe-agent: websocket recovered\n")
					}
				}
			}
			if conn == nil || time.Now().Before(nextReport) {
				continue
			}
			nextReport = time.Now().Add(a.interval)
			if err := a.sendReport(conn); err != nil {
				fmt.Fprintf(os.Stderr, "dsh-probe-agent: report failed: %v\n", err)
				conn.close()
				conn = nil
				readDone = nil
				continue
			}
			a.noteSuccess()
			a.clearDelivered()
		case <-heartbeat.C:
			if conn == nil {
				continue
			}
			if err := conn.writePing(); err != nil {
				fmt.Fprintf(os.Stderr, "dsh-probe-agent: heartbeat failed: %v\n", err)
				conn.close()
				conn = nil
				readDone = nil
			}
		case <-readDone:
			fmt.Printf("dsh-probe-agent: websocket disconnected\n")
			if conn != nil {
				conn.close()
			}
			conn = nil
			readDone = nil
		}
	}
}

// runPostFallback reports over POST until a socket can be re-established.
//
// The pull loop is what makes POST usable for commands: without it a queued
// command would wait for the next report instead of arriving at once.
func (a *agent) runPostFallback() (*safeConn, chan struct{}) {
	stop := make(chan struct{})
	defer close(stop)
	go a.pullLoop(stop, a.longClient())

	report := time.NewTicker(a.interval)
	defer report.Stop()
	reconnect := time.NewTicker(a.reconnectInterval)
	defer reconnect.Stop()

	// Report once immediately: the panel should not have to wait an interval.
	a.postReport(a.client)
	a.clearDelivered()

	for {
		select {
		case <-report.C:
			a.postReport(a.client)
			a.clearDelivered()
		case <-reconnect.C:
			conn, err := a.dial()
			if err != nil {
				continue
			}
			fmt.Printf("dsh-probe-agent: websocket reconnected\n")
			done := make(chan struct{})
			go a.readLoop(conn, done)
			return conn, done
		}
	}
}

// sample builds one report from the current counters.
func (a *agent) sample() report {
	a.mu.Lock()
	defer a.mu.Unlock()

	current, ok := readCPU()
	cpu := 0.0
	if ok && a.prevCPU.total != 0 {
		cpu = cpuPercent(a.prevCPU, current)
	}
	if ok {
		a.prevCPU = current
	}

	netNow := readNetwork()
	rxRate, txRate := 0.0, 0.0
	now := time.Now()
	if !a.prevNetTime.IsZero() {
		elapsed := now.Sub(a.prevNetTime).Seconds()
		if elapsed > 0 {
			rxRate = float64(netNow.TotalRx-a.prevNet.TotalRx) / elapsed
			txRate = float64(netNow.TotalTx-a.prevNet.TotalTx) / elapsed
			if rxRate < 0 {
				rxRate = 0
			}
			if txRate < 0 {
				txRate = 0
			}
		}
	}
	a.prevNet = netNow
	a.prevNetTime = now

	// The egress address never changes often enough to ask on every report.
	if !a.ipFetched {
		a.ipFetched = true
		a.publicIP = publicIP()
	}

	out := report{
		V:              1,
		AgentVersion:   version,
		Hostname:       a.name,
		OS:             readOS(),
		Arch:           readArch(),
		Kernel:         readKernel(),
		Cores:          readCores(),
		CPUModel:       readCPUModel(),
		Virtualization: readVirtualization(),
		Uptime:         readUptime(),
		CPU:            cpu,
		Mem:            readMemory(),
		Disk:           readDisk(a.disk),
		Load:           readLoad(),
		Net: network{
			RxRate:  rxRate,
			TxRate:  txRate,
			TotalRx: netNow.TotalRx,
			TotalTx: netNow.TotalTx,
		},
		Conn:        readConns(),
		GPU:         readGPU(),
		IP:          a.publicIP,
		ReportedAt:  now.UnixMilli(),
		Pings:       a.pending,
		AckEventIDs: a.pendingAck,
	}
	if out.Pings == nil {
		out.Pings = []pingOut{}
	}
	if out.AckEventIDs == nil {
		out.AckEventIDs = []string{}
	}
	return out
}

// clearDelivered drops what a successful report carried: the ping samples it
// included, and the event ids the panel has now seen.
func (a *agent) clearDelivered() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.pending = nil
	a.pendingAck = nil
}

// takeAck harvests the pending acknowledgements for a pull request.
func (a *agent) takeAck() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := a.pendingAck
	a.pendingAck = nil
	if out == nil {
		return []string{}
	}
	return out
}

// noteFailure counts a failed report so `--once` can exit non-zero.
func (a *agent) noteFailure(err error) {
	a.mu.Lock()
	a.failures++
	failures := a.failures
	a.mu.Unlock()
	if failures == 1 || failures%20 == 0 {
		fmt.Fprintf(os.Stderr, "dsh-probe-agent: report failed (%dx): %v\n", failures, err)
	}
}

// noteSuccess resets the failure counter after a delivered report.
func (a *agent) noteSuccess() {
	a.mu.Lock()
	recovered := a.failures
	a.failures = 0
	a.mu.Unlock()
	if recovered > 0 {
		fmt.Printf("dsh-probe-agent: reporting recovered after %d failure(s)\n", recovered)
	}
}

// handleEvents runs whatever the panel sent, in arrival order.
func (a *agent) handleEvents(list []event) {
	for _, item := range list {
		a.handleEvent(item)
	}
}

// handleEvent runs one server-to-agent command.
//
// Work that can take time runs on its own goroutine: a shell command or a file
// read must never stall the report loop.
func (a *agent) handleEvent(item event) {
	if !firstSeen(item.ID) {
		return
	}
	if !remoteControlAllowed(item.Method) {
		fmt.Fprintf(os.Stderr, "dsh-probe-agent: refused %s: %s\n", item.Method, remoteDisabledMessage)
		// A refused command must still answer, or the panel waits out its TTL.
		switch item.Method {
		case methodExec:
			if eventID, _ := item.Params["eventId"].(string); eventID != "" {
				a.postResult(methodTaskResult, execResult{EventID: eventID, OK: false, Code: -1, Stderr: remoteDisabledMessage})
			}
		case methodFile:
			if requestID, _ := item.Params["requestId"].(string); requestID != "" {
				a.postResult(methodFileResult, fileResult{RequestID: requestID, OK: false, Error: remoteDisabledMessage})
			}
		}
		return
	}

	switch item.Method {
	case methodPing:
		taskID, _ := item.Params["taskId"].(string)
		kind, _ := item.Params["type"].(string)
		target, _ := item.Params["target"].(string)
		if taskID == "" || target == "" {
			return
		}
		go func() {
			ms := runProbe(kind, target)
			a.mu.Lock()
			a.pending = append(a.pending, pingOut{TaskID: taskID, MS: ms})
			a.mu.Unlock()
			if ms != nil {
				fmt.Printf("dsh-probe-agent: %s %s -> %.2fms\n", kind, target, *ms)
			} else {
				fmt.Printf("dsh-probe-agent: %s %s -> loss\n", kind, target)
			}
		}()
	case methodFile:
		requestID, _ := item.Params["requestId"].(string)
		op, _ := item.Params["op"].(string)
		args, _ := item.Params["args"].(map[string]any)
		if requestID == "" || op == "" {
			return
		}
		go func() {
			result := runFileOp(requestID, op, args)
			a.postResult(methodFileResult, result)
			fmt.Printf("dsh-probe-agent: file %s %v (ok=%v)\n", op, item.Params["path"], result.OK)
		}()
	case methodTerminalRequest:
		// Komari names the parameter `request_id`; the panel sends the session id
		// under both names so a copy of either side stays compatible.
		requestID, _ := item.Params["request_id"].(string)
		if requestID == "" {
			requestID, _ = item.Params["sessionId"].(string)
		}
		if requestID == "" {
			return
		}
		go startTerminal(requestID)
	case methodExec:
		eventID, _ := item.Params["eventId"].(string)
		command, _ := item.Params["command"].(string)
		if eventID == "" || command == "" {
			return
		}
		go func() {
			result := runCommand(eventID, command)
			a.postResult(methodTaskResult, result)
			state := "ok"
			if !result.OK {
				state = "failed"
			}
			fmt.Printf("dsh-probe-agent: exec %s: %s\n", state, command)
		}()
	case methodSwitchVersion:
		target, _ := item.Params["version"].(string)
		if target == "" || target == version {
			return
		}
		go func() {
			fmt.Printf("dsh-probe-agent: upgrading %s -> %s\n", version, target)
			if err := upgradeSelf(target); err != nil {
				fmt.Fprintf(os.Stderr, "dsh-probe-agent: upgrade failed: %v\n", err)
			}
		}()
	}
}

// newHTTPClient builds the reporter's client.
//
// DSPROBE_INSECURE=1 skips certificate verification, mirroring Komari's
// --ignore-unsafe-cert: a panel reached over a self-signed certificate is common
// on a LAN, and the report carries nothing an eavesdropper could replay for
// another host (the token is per host).
func newHTTPClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if env("DSPROBE_INSECURE", "") == "1" {
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	return &http.Client{Timeout: 15 * time.Second, Transport: transport}
}

// longClient is the client for `agent.pull`, which the panel holds open.
func (a *agent) longClient() *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if env("DSPROBE_INSECURE", "") == "1" {
		transport.TLSClientConfig = &tls.Config{InsecureSkipVerify: true}
	}
	return &http.Client{Timeout: 40 * time.Second, Transport: transport}
}

// env reads an environment variable with a fallback.
func env(key, fallback string) string {
	if value, ok := os.LookupEnv(key); ok && value != "" {
		return value
	}
	return fallback
}

// durationEnv reads an integer number of seconds.
func durationEnv(key string, fallback int) time.Duration {
	raw := env(key, "")
	if raw == "" {
		return time.Duration(fallback) * time.Second
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < 1 {
		return time.Duration(fallback) * time.Second
	}
	return time.Duration(value) * time.Second
}

// intEnv reads an integer with a fallback.
func intEnv(key string, fallback int) int {
	raw := env(key, "")
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value < 0 {
		return fallback
	}
	return value
}

// readLimited reads a small response body and trims it.
func readLimited(response *http.Response, limit int64) (string, error) {
	raw, err := io.ReadAll(io.LimitReader(response.Body, limit))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(raw)), nil
}
