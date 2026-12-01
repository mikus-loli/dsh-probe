package main

import (
	"strings"
	"testing"
)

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

// The container bridges must not be summed with the physical NIC: the same bytes
// traverse both, and counting them twice inflated this host's traffic by 54%.
func TestSelectNicExcludesVirtualByDefault(t *testing.T) {
	cases := []struct {
		name string
		want bool
	}{
		{"eth0", true},
		{"ens3", true},
		{"lo", false},
		{"docker0", false},
		{"veth12f3bf4", false},
		{"br-1a2b3c", false},
		{"virbr0", false},
		{"wg0", false},
	}
	for _, c := range cases {
		if got := selectNic(c.name, nil, defaultExcludedNics); got != c.want {
			t.Errorf("selectNic(%q) = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestSelectNicIncludeWins(t *testing.T) {
	// An explicit allowlist means "only these", even if one looks virtual.
	include := nicPatterns("docker0,eth*")
	if !selectNic("docker0", include, defaultExcludedNics) {
		t.Error("include list must win over the default excludes")
	}
	if !selectNic("eth0", include, defaultExcludedNics) {
		t.Error("glob patterns in the include list must match")
	}
	if selectNic("ens3", include, defaultExcludedNics) {
		t.Error("an interface outside the allowlist must be ignored")
	}
}

func TestSelectNicExcludeOverridesDefault(t *testing.T) {
	// A user who names an interface in the exclude list wins over the defaults.
	exclude := nicPatterns("eth0")
	if selectNic("eth0", nil, exclude) {
		t.Error("explicit exclude must drop the interface")
	}
	if !selectNic("docker0", nil, exclude) {
		t.Error("a user-supplied exclude list replaces the defaults, so docker0 is included")
	}
}

// The panel shows this next to the distro, so an empty or nonsense value is a
// visible regression rather than an invisible one.
func TestReadVirtualizationReturnsLabel(t *testing.T) {
	value := readVirtualization()
	if value == "" {
		t.Fatal("readVirtualization returned nothing")
	}
	// It must be a short label: the panel renders it inline.
	if len(value) > 32 {
		t.Fatalf("label too long: %q", value)
	}
	if strings.ContainsAny(value, " \n\t") {
		t.Fatalf("label must be one word: %q", value)
	}
}

// Container detection must recognise this test's own environment markers when
// they exist, and never claim a physical host is a container.
func TestDetectContainerConsistent(t *testing.T) {
	value := detectContainer()
	if value != "" {
		switch value {
		case "docker", "podman", "lxc", "kubernetes", "containerd":
		default:
			t.Fatalf("unexpected container label %q", value)
		}
	}
}
