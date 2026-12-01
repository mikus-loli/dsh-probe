package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

/** Run one operation and fail the test if it did not succeed. */
func mustOp(t *testing.T, op string, args map[string]any) map[string]any {
	t.Helper()
	result := runFileOp("req", op, args)
	if !result.OK {
		t.Fatalf("%s failed: %s", op, result.Error)
	}
	return result.Result
}

/** Run one operation expecting a specific failure substring. */
func mustFail(t *testing.T, op string, args map[string]any, contains string) {
	t.Helper()
	result := runFileOp("req", op, args)
	if result.OK {
		t.Fatalf("%s unexpectedly succeeded", op)
	}
	if !strings.Contains(result.Error, contains) {
		t.Fatalf("%s error = %q, want it to mention %q", op, result.Error, contains)
	}
}

func TestFileOpListRoots(t *testing.T) {
	result := runFileOp("req", "list_roots", map[string]any{})
	if !result.OK {
		t.Fatalf("list_roots failed: %s", result.Error)
	}
	roots, ok := result.Result["roots"].([]map[string]any)
	if !ok || len(roots) == 0 {
		t.Fatalf("roots = %v", result.Result["roots"])
	}
	// `/` is always present, and pseudo filesystems are filtered out of a picker.
	found := false
	for _, root := range roots {
		if root["path"] == "/" {
			found = true
		}
		if strings.HasPrefix(root["path"].(string), "/proc") {
			t.Fatalf("pseudo filesystem leaked into the roots: %v", root)
		}
	}
	if !found {
		t.Fatal("the filesystem root is missing")
	}
}

func TestFileOpCreate(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "new.txt")
	result := mustOp(t, "create", map[string]any{"path": path})
	if result["existed"] != false {
		t.Fatalf("existed = %v, want false", result["existed"])
	}
	if info, err := os.Stat(path); err != nil || info.Size() != 0 {
		t.Fatalf("file was not created: %v", err)
	}
	// A second create reports the existing file instead of truncating it.
	result = mustOp(t, "create", map[string]any{"path": path})
	if result["existed"] != true {
		t.Fatalf("existed = %v, want true", result["existed"])
	}
}

func TestFileOpChmod(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "script.sh")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	result := mustOp(t, "chmod", map[string]any{"path": path, "mode": "0755"})
	if result["mode"] != "0755" {
		t.Fatalf("mode = %v", result["mode"])
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o755 {
		t.Fatalf("permissions = %o", info.Mode().Perm())
	}
	// The bare form (no leading zero) is accepted too, and a bad mode is refused.
	mustOp(t, "chmod", map[string]any{"path": path, "mode": "644"})
	mustFail(t, "chmod", map[string]any{"path": path, "mode": "rwx"}, "octal")
	mustFail(t, "chmod", map[string]any{"path": path}, "mode is required")
}

func TestFileOpMoveAndCopy(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(source, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}

	// copy leaves the source alone
	copied := filepath.Join(dir, "b.txt")
	mustOp(t, "copy", map[string]any{"source": source, "destination": copied})
	if body, err := os.ReadFile(copied); err != nil || string(body) != "hello" {
		t.Fatalf("copy content = %q, err %v", body, err)
	}
	if _, err := os.Stat(source); err != nil {
		t.Fatal("copy removed the source")
	}

	// copy refuses to clobber
	mustFail(t, "copy", map[string]any{"source": source, "destination": copied}, "already exists")

	// move removes the source
	moved := filepath.Join(dir, "c.txt")
	mustOp(t, "move", map[string]any{"source": copied, "destination": moved})
	if _, err := os.Stat(copied); !os.IsNotExist(err) {
		t.Fatal("move left the source behind")
	}
	if body, err := os.ReadFile(moved); err != nil || string(body) != "hello" {
		t.Fatalf("moved content = %q, err %v", body, err)
	}

	// move refuses to clobber and needs both paths
	mustFail(t, "move", map[string]any{"source": moved, "destination": source}, "already exists")
	mustFail(t, "move", map[string]any{"source": moved}, "required")
	mustFail(t, "copy", map[string]any{"source": "relative", "destination": moved}, "absolute")
	mustFail(t, "copy", map[string]any{"source": dir, "destination": filepath.Join(dir, "d2")}, "directory")
}

func TestFileOpChown(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "owned.txt")
	if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Keep the current user: nothing to change means an error, and changing to
	// the same owner must succeed.
	mustFail(t, "chown", map[string]any{"path": path}, "required")
	result := mustOp(t, "chown", map[string]any{"path": path, "owner": "root", "group": "root"})
	if result["uid"] != 0 {
		t.Fatalf("uid = %v, want 0", result["uid"])
	}
	mustFail(t, "chown", map[string]any{"path": path, "owner": "no-such-user-xyz"}, "unknown owner")
}

func TestFileOpSearchByName(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "alpha.txt"), []byte("one"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "beta.log"), []byte("needle here"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sub", "alpha2.txt"), []byte("two"), 0o644); err != nil {
		t.Fatal(err)
	}

	result := mustOp(t, "search", map[string]any{"path": dir, "query": "alpha"})
	matches, _ := result["matches"].([]map[string]any)
	if len(matches) != 2 {
		t.Fatalf("matches = %v", matches)
	}
	if result["limited"] != false {
		t.Fatalf("limited = %v", result["limited"])
	}

	mustFail(t, "search", map[string]any{"path": dir}, "query is required")
}

func TestFileOpSearchByContent(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(file, []byte("first line\nsecond NEEDLE line\nthird\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	result := mustOp(t, "search", map[string]any{"path": dir, "query": "needle", "content": true})
	matches, _ := result["matches"].([]map[string]any)
	if len(matches) != 1 {
		t.Fatalf("matches = %v", matches)
	}
	if matches[0]["line"] != 2 {
		t.Fatalf("line = %v, want 2", matches[0]["line"])
	}
	if !strings.Contains(matches[0]["text"].(string), "NEEDLE") {
		t.Fatalf("text = %v", matches[0]["text"])
	}
}

func TestSearchSkipsHugeFiles(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "big.log")
	// Sparse-ish: the size check must happen before reading, so this content
	// never gets scanned.
	handle, err := os.Create(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := handle.Truncate(searchContentMaxBytes + 1); err != nil {
		t.Fatal(err)
	}
	_ = handle.Close()

	result := mustOp(t, "search", map[string]any{"path": dir, "query": "anything", "content": true})
	matches, _ := result["matches"].([]map[string]any)
	if len(matches) != 0 {
		t.Fatalf("a file past the content limit was scanned: %v", matches)
	}
}

func TestDeleteRefusesRoot(t *testing.T) {
	mustFail(t, "delete", map[string]any{"path": "/"}, "refusing")
}

func TestUnknownOp(t *testing.T) {
	mustFail(t, "teleport", map[string]any{"path": "/tmp"}, "unknown op")
}

func TestParseMode(t *testing.T) {
	cases := []struct {
		in      string
		want    os.FileMode
		wantErr bool
	}{
		{"0755", 0o755, false},
		{"755", 0o755, false},
		{"644", 0o644, false},
		{"u+x", 0, true},
		{"", 0, true},
		{"999", 0, true},
		{"rwx", 0, true},
	}
	for _, item := range cases {
		got, err := parseMode(item.in)
		if item.wantErr {
			if err == nil {
				t.Fatalf("parseMode(%q) did not fail", item.in)
			}
			continue
		}
		if err != nil {
			t.Fatalf("parseMode(%q): %v", item.in, err)
		}
		if got.Perm() != item.want.Perm() {
			t.Fatalf("parseMode(%q) = %o, want %o", item.in, got.Perm(), item.want.Perm())
		}
	}
}
