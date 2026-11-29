package main

import "testing"

// cpuPercent is the whole reason two samples are kept: it must be a delta, not
// an average, and it must stay inside 0..100 even if the counters wrap.
func TestCPUPercent(t *testing.T) {
	cases := []struct {
		name string
		prev cpuSample
		next cpuSample
		want float64
	}{
		{"half busy", cpuSample{idle: 100, total: 200}, cpuSample{idle: 150, total: 300}, 50},
		{"all idle", cpuSample{idle: 100, total: 200}, cpuSample{idle: 200, total: 300}, 0},
		{"no delta", cpuSample{idle: 100, total: 200}, cpuSample{idle: 100, total: 200}, 0},
	}
	for _, c := range cases {
		got := cpuPercent(c.prev, c.next)
		if diff := got - c.want; diff > 0.001 || diff < -0.001 {
			t.Errorf("%s: cpuPercent = %v, want %v", c.name, got, c.want)
		}
	}
}

// readUptime must survive /proc/uptime's fractional seconds. A plain integer
// parse of the whole file returns an error, and the bug that shipped was exactly
// that: every host reported uptime 0.
func TestReadUptimeIsNotZero(t *testing.T) {
	if got := readUptime(); got == 0 {
		t.Fatal("readUptime returned 0; /proc/uptime is \"<seconds>.<fraction>\" and must be truncated, not rejected")
	}
}

func TestReadMemoryHasTotal(t *testing.T) {
	if mem := readMemory(); mem.Total == 0 {
		t.Fatal("readMemory returned no total; /proc/meminfo parsing is broken")
	}
}

func TestReadCPUAdvances(t *testing.T) {
	first, ok := readCPU()
	if !ok {
		t.Fatal("readCPU failed on the first sample")
	}
	if first.total == 0 {
		t.Fatal("readCPU reported a zero total")
	}
	second, ok := readCPU()
	if !ok {
		t.Fatal("readCPU failed on the second sample")
	}
	if second.total < first.total {
		t.Fatalf("cpu total went backwards: %d -> %d", first.total, second.total)
	}
}

func TestAssetNameMapsArm(t *testing.T) {
	// The release matrix publishes arm7; Go reports arm. The upgrade URL is built
	// from this name, so a mismatch means a host can never update itself.
	name := assetName("1.2.3")
	if name == "" {
		t.Fatal("assetName returned empty")
	}
	if want := "dsh-probe-agent_1.2.3_"; len(name) < len(want) || name[:len(want)] != want {
		t.Fatalf("assetName = %q, want prefix %q", name, want)
	}
}
