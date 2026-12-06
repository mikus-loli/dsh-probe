package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

/** Base64 helpers, matching the wire format the panel uses. */
func encodeBase64(value string) string {
	return base64.StdEncoding.EncodeToString([]byte(value))
}

func decodeBase64(t *testing.T, value string) string {
	t.Helper()
	data, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		t.Fatalf("bad base64: %v", err)
	}
	return string(data)
}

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
	// Nothing to change is an error.
	mustFail(t, "chown", map[string]any{"path": path}, "required")
	// An unknown name is caught before the syscall, deterministically.
	mustFail(t, "chown", map[string]any{"path": path, "owner": "no-such-user-xyz"}, "unknown owner")

	// Changing ownership needs privilege, so only assert it when the test runs
	// with some: on CI the runner owns the file and cannot chown it to anyone
	// else, and a failure there would say nothing about this code.
	if os.Geteuid() == 0 {
		result := mustOp(t, "chown", map[string]any{"path": path, "owner": "root", "group": "root"})
		if result["uid"] != 0 {
			t.Fatalf("uid = %v, want 0", result["uid"])
		}
	} else {
		// The syscall itself must still be attempted and its refusal reported,
		// not swallowed: chown to another owner as an unprivileged user fails.
		failed := runFileOp("req", "chown", map[string]any{"path": path, "uid": 0, "gid": 0})
		if failed.OK {
			t.Fatal("an unprivileged chown to uid 0 reported success")
		}
		if !strings.Contains(strings.ToLower(failed.Error), "operation not permitted") {
			t.Fatalf("error = %q, want the kernel's refusal", failed.Error)
		}
	}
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

// `uid: 0` means root, not "unset": a `-1` sentinel driven by the value instead
// of by the key's presence silently skipped the change.
func TestChownAcceptsZeroID(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "f.txt")
	if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	uid, gid, err := resolveOwnership(map[string]any{"uid": float64(0), "gid": float64(0)})
	if err != nil {
		t.Fatalf("resolveOwnership: %v", err)
	}
	if uid != 0 || gid != 0 {
		t.Fatalf("uid = %d, gid = %d; want 0, 0", uid, gid)
	}
	// An absent key still means "leave it alone".
	uid, gid, err = resolveOwnership(map[string]any{"uid": float64(0)})
	if err != nil || uid != 0 || gid != -1 {
		t.Fatalf("uid = %d, gid = %d, err %v", uid, gid, err)
	}
	// And a negative or fractional id is refused rather than coerced.
	for _, bad := range []any{float64(-1), float64(1.5), "abc", true} {
		if _, _, err := resolveOwnership(map[string]any{"uid": bad}); err == nil {
			t.Fatalf("uid %v was accepted", bad)
		}
	}
}

// A refused chown must be reported, not swallowed: this is the branch CI takes
// when it runs unprivileged.
func TestChownRefusalSurfaces(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "f.txt")
	if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	result := runFileOp("req", "chown", map[string]any{"path": path, "uid": 0, "gid": 0})
	if os.Geteuid() == 0 {
		if !result.OK {
			t.Fatalf("root should be able to chown: %s", result.Error)
		}
		return
	}
	if result.OK {
		t.Fatal("an unprivileged chown to uid 0 reported success")
	}
	if !strings.Contains(strings.ToLower(result.Error), "operation not permitted") {
		t.Fatalf("error = %q, want the kernel's refusal", result.Error)
	}
}

// TestReadChunk walks a file one window at a time, the way the panel does for a
// file larger than one reply can carry.
func TestReadChunk(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "big.bin")
	// Three windows plus a short tail.
	body := strings.Repeat("abcdefgh", maxChunkBytes/8)
	body += "TAIL"
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}

	var assembled strings.Builder
	offset := 0
	for page := 0; page < 10; page++ {
		result := mustOp(t, "read", map[string]any{"path": path, "offset": offset})
		if result["eof"] == true {
			assembled.WriteString(decodeBase64(t, result["content"].(string)))
			break
		}
		if result["total"].(int64) != int64(len(body)) {
			t.Fatalf("total = %v, want %d", result["total"], len(body))
		}
		if result["offset"].(int64) != int64(offset) {
			t.Fatalf("offset = %v, want %d", result["offset"], offset)
		}
		assembled.WriteString(decodeBase64(t, result["content"].(string)))
		offset = int(result["next"].(int64))
	}
	if assembled.String() != body {
		t.Fatalf("assembled %d bytes, want %d", assembled.Len(), len(body))
	}
}

// TestReadChunkSmall stays a single reply: the panel must not need two round
// trips for a file that already fits.
func TestReadChunkSmall(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "small.txt")
	if err := os.WriteFile(path, []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	result := mustOp(t, "read", map[string]any{"path": path})
	if result["content"] != "aGVsbG8=" {
		t.Fatalf("content = %v", result["content"])
	}
	if result["eof"] != true {
		t.Fatalf("eof = %v, want true", result["eof"])
	}
}

// TestWriteChunk assembles a file from out-of-order windows, which is what the
// panel's parallel pool does after the first window lands.
func TestWriteChunk(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "assembled.bin")
	first := strings.Repeat("A", maxChunkBytes)
	second := strings.Repeat("B", 100)
	whole := first + second

	mustOp(t, "write", map[string]any{
		"path": path, "offset": 0, "total": len(whole), "content": encodeBase64(first),
	})
	mustOp(t, "write", map[string]any{
		"path": path, "offset": len(first), "total": len(whole), "content": encodeBase64(second),
	})
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != whole {
		t.Fatalf("wrote %d bytes, want %d", len(data), len(whole))
	}
}

// TestWriteChunkOverrun rejects a window that claims to end past the declared
// size: a truncated upload must be visible, not silently short.
func TestWriteChunkOverrun(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "short.bin")
	mustFail(t, "write", map[string]any{
		"path": path, "offset": 0, "total": 3, "content": encodeBase64("too long"),
	}, "past the declared")
}

// TestWriteChunkTruncates reproduces the editor's save: the same path, a smaller
// body, no stale tail left behind.
func TestWriteChunkTruncates(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "shrink.txt")
	mustOp(t, "write", map[string]any{"path": path, "content": encodeBase64("0123456789")})
	mustOp(t, "write", map[string]any{"path": path, "content": encodeBase64("abc")})
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(data) != "abc" {
		t.Fatalf("data = %q, want %q", data, "abc")
	}
}

// TestReadChunkBadOffset refuses a window that starts past the end.
func TestReadChunkBadOffset(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "tiny.txt")
	if err := os.WriteFile(path, []byte("abc"), 0o644); err != nil {
		t.Fatal(err)
	}
	mustFail(t, "read", map[string]any{"path": path, "offset": 99}, "outside the file")
}
