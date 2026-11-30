package main

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// Limits: the report is one POST, so a file read has to stay small. Reads larger
// than this are refused rather than silently truncated — a truncated file would
// look complete in an editor.
const (
	maxReadBytes  = 256 * 1024
	maxWriteBytes = 256 * 1024
)

// fileResult is one file operation's outcome, returned with the next report.
type fileResult struct {
	RequestID string         `json:"requestId"`
	OK        bool           `json:"ok"`
	Result    map[string]any `json:"result,omitempty"`
	Error     string         `json:"error,omitempty"`
}

// fileEntry is one row of a directory listing.
type fileEntry struct {
	Name    string `json:"name"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	Mode    string `json:"mode"`
	ModTime int64  `json:"modTime"`
	Link    string `json:"link,omitempty"`
}

// runFileOp executes one file operation.
//
// Paths are taken as given: the agent runs as whatever user installed it, and
// restricting paths here would give a false sense of safety — the same user can
// already run any command through the exec channel. The panel asks for
// confirmation before anything writes.
func runFileOp(requestID, op string, args map[string]any) fileResult {
	path, _ := args["path"].(string)
	fail := func(err string) fileResult {
		return fileResult{RequestID: requestID, OK: false, Error: err}
	}
	if path == "" {
		return fail("path is required")
	}
	if !filepath.IsAbs(path) {
		return fail("path must be absolute")
	}
	clean := filepath.Clean(path)

	switch op {
	case "list":
		entries, err := os.ReadDir(clean)
		if err != nil {
			return fail(err.Error())
		}
		out := make([]fileEntry, 0, len(entries))
		for _, entry := range entries {
			info, err := entry.Info()
			if err != nil {
				continue
			}
			item := fileEntry{
				Name:    entry.Name(),
				IsDir:   entry.IsDir(),
				Size:    info.Size(),
				Mode:    info.Mode().String(),
				ModTime: info.ModTime().UnixMilli(),
			}
			if info.Mode()&os.ModeSymlink != 0 {
				if target, err := os.Readlink(filepath.Join(clean, entry.Name())); err == nil {
					item.Link = target
				}
			}
			out = append(out, item)
		}
		// Directories first, then name — what every file manager does.
		sort.SliceStable(out, func(i, j int) bool {
			if out[i].IsDir != out[j].IsDir {
				return out[i].IsDir
			}
			return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
		})
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
			"path":    clean,
			"parent":  filepath.Dir(clean),
			"entries": out,
		}}

	case "stat":
		info, err := os.Stat(clean)
		if err != nil {
			return fail(err.Error())
		}
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
			"path": clean, "isDir": info.IsDir(), "size": info.Size(),
			"mode": info.Mode().String(), "modTime": info.ModTime().UnixMilli(),
		}}

	case "read":
		info, err := os.Stat(clean)
		if err != nil {
			return fail(err.Error())
		}
		if info.IsDir() {
			return fail("path is a directory")
		}
		if info.Size() > maxReadBytes {
			return fail(fmt.Sprintf("file is %d bytes; limit is %d", info.Size(), maxReadBytes))
		}
		data, err := os.ReadFile(clean)
		if err != nil {
			return fail(err.Error())
		}
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
			"path": clean,
			// Base64 so binary files survive the JSON hop; the UI decodes text.
			"content": base64.StdEncoding.EncodeToString(data),
			"size":    len(data),
		}}

	case "write":
		content, _ := args["content"].(string)
		data, err := base64.StdEncoding.DecodeString(content)
		if err != nil {
			return fail("content must be base64")
		}
		if len(data) > maxWriteBytes {
			return fail(fmt.Sprintf("content is %d bytes; limit is %d", len(data), maxWriteBytes))
		}
		mode := os.FileMode(0o644)
		if rawMode, ok := args["mode"].(string); ok && rawMode != "" {
			var parsed uint32
			if _, err := fmt.Sscanf(rawMode, "%o", &parsed); err == nil {
				mode = os.FileMode(parsed)
			}
		}
		if err := os.WriteFile(clean, data, mode.Perm()); err != nil {
			return fail(err.Error())
		}
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
			"path": clean, "size": len(data),
		}}

	case "mkdir":
		if err := os.MkdirAll(clean, 0o755); err != nil {
			return fail(err.Error())
		}
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{"path": clean}}

	case "delete":
		info, err := os.Stat(clean)
		if err != nil {
			return fail(err.Error())
		}
		if clean == "/" {
			return fail("refusing to remove /")
		}
		if info.IsDir() {
			// Only empty directories: a recursive delete over an event channel is
			// too easy to misfire on.
			if err := os.Remove(clean); err != nil {
				return fail(err.Error())
			}
		} else if err := os.Remove(clean); err != nil {
			return fail(err.Error())
		}
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{"path": clean}}

	default:
		return fail("unknown op: " + op)
	}
}
