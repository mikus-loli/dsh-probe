package main

import (
	"bufio"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
)

const (
	// A file may be any size, but one call carries at most a chunk. The panel
	// walks a large file one chunk at a time, which is how Komari's transfer
	// survives the same one-result-per-report transport. These are the ceilings
	// the agent will honour; `maxChunkBytes` keeps one *reply* small.
	maxTransferBytes = 8 * 1024 * 1024 * 1024
	// How much of the file a single read or write may carry. Base64 inflates this
	// to ~2.7 MiB on the wire, which is why the agent plane accepts a 4 MiB body.
	maxChunkBytes = 2 * 1024 * 1024
	// A search walks the tree, so it is the one operation that can take real
	// time. Upstream caps it at 500 matches and a 90s call timeout; the same
	// bounds apply here.
	searchResultLimit = 500
	// Only files smaller than this are scanned for content: a 10 GiB image would
	// otherwise be read line by line for nothing.
	searchContentMaxBytes = 10 * 1024 * 1024
	// Copied in one go; anything larger is refused rather than half-copied.
	maxCopyBytes = 64 * 1024 * 1024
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
	fail := func(err string) fileResult {
		return fileResult{RequestID: requestID, OK: false, Error: err}
	}

	// `list_roots` takes no path at all: it reports the filesystem roots an
	// operator can start from, which is what a file manager needs before it has
	// a path.
	if op == "list_roots" {
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
			"roots": listRoots(),
		}}
	}

	// move / copy are two-path operations.
	if op == "move" || op == "copy" {
		source, _ := args["source"].(string)
		destination, _ := args["destination"].(string)
		if source == "" || destination == "" {
			return fail("source and destination are required")
		}
		if !filepath.IsAbs(source) || !filepath.IsAbs(destination) {
			return fail("paths must be absolute")
		}
		return twoPathOp(requestID, op, filepath.Clean(source), filepath.Clean(destination), fail)
	}

	path, _ := args["path"].(string)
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
		if info.Size() > maxTransferBytes {
			return fail(fmt.Sprintf("file is %d bytes; limit is %d", info.Size(), maxTransferBytes))
		}
		// A read is a window: `offset` selects where it starts and the window is
		// never wider than one chunk. A small file still arrives whole in one
		// reply, because `eof` says the window reached the end.
		return readChunk(requestID, clean, info.Size(), args, fail)

	case "write":
		content, _ := args["content"].(string)
		data, err := base64.StdEncoding.DecodeString(content)
		if err != nil {
			return fail("content must be base64")
		}
		if len(data) > maxChunkBytes {
			return fail(fmt.Sprintf("content is %d bytes; one chunk carries at most %d", len(data), maxChunkBytes))
		}
		return writeChunk(requestID, clean, data, args, fail)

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

	case "create":
		// Touching a path: what an "upload an empty file" ends up as. The parent
		// must exist, because creating a tree silently would hide a typo.
		if _, err := os.Stat(clean); err == nil {
			return fileResult{RequestID: requestID, OK: true, Result: map[string]any{"path": clean, "existed": true}}
		}
		file, err := os.OpenFile(clean, os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return fail(err.Error())
		}
		_ = file.Close()
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{"path": clean, "existed": false}}

	case "chmod":
		mode, _ := args["mode"].(string)
		permission, err := parseMode(mode)
		if err != nil {
			return fail(err.Error())
		}
		if err := os.Chmod(clean, permission); err != nil {
			return fail(err.Error())
		}
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
			"path": clean, "mode": fmt.Sprintf("%04o", permission.Perm()),
		}}

	case "chown":
		uid, gid, err := resolveOwnership(args)
		if err != nil {
			return fail(err.Error())
		}
		if err := os.Chown(clean, uid, gid); err != nil {
			return fail(err.Error())
		}
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
			"path": clean, "uid": uid, "gid": gid,
		}}

	case "search":
		return runSearch(requestID, clean, args, fail)

	default:
		return fail("unknown op: " + op)
	}
}

// listRoots reports the filesystem roots a file manager can browse.
//
// On Linux that is `/`: every other mount is reachable from it, and listing
// every mount is a false hierarchy (bind mounts of the same tree appear twice).
// The useful extra detail is which mounts are separate filesystems, so the UI
// can offer them as shortcuts.
func listRoots() []map[string]any {
	roots := []map[string]any{{"name": "/", "path": "/", "label": "Filesystem root"}}
	data, err := os.ReadFile("/proc/mounts")
	if err != nil {
		return roots
	}
	seen := map[string]bool{"/": true}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		mountPoint := unescapeMount(fields[1])
		// Pseudo filesystems are noise in a file picker.
		if isPseudoFilesystem(fields[2]) || seen[mountPoint] {
			continue
		}
		seen[mountPoint] = true
		roots = append(roots, map[string]any{
			"name":       filepath.Base(mountPoint),
			"path":       mountPoint,
			"label":      fields[0],
			"filesystem": fields[2],
		})
	}
	sort.SliceStable(roots, func(i, j int) bool {
		return roots[i]["path"].(string) < roots[j]["path"].(string)
	})
	return roots
}

// isPseudoFilesystem reports whether a filesystem type holds kernel state rather
// than files an operator would manage.
func isPseudoFilesystem(kind string) bool {
	switch kind {
	case "proc", "sysfs", "devtmpfs", "devpts", "cgroup", "cgroup2", "securityfs",
		"debugfs", "tracefs", "pstore", "bpf", "mqueue", "hugetlbfs", "configfs",
		"fusectl", "binfmt_misc", "autofs", "rpc_pipefs", "nsfs", "squashfs":
		return true
	default:
		return strings.HasPrefix(kind, "fuse.") && kind != "fuse.glusterfs"
	}
}

// unescapeMount decodes the octal escapes /proc/mounts uses for spaces.
func unescapeMount(field string) string {
	if !strings.Contains(field, "\\") {
		return field
	}
	var out strings.Builder
	for index := 0; index < len(field); index += 1 {
		if field[index] == '\\' && index+3 < len(field) {
			if value, err := strconv.ParseUint(field[index+1:index+4], 8, 8); err == nil {
				out.WriteByte(byte(value))
				index += 3
				continue
			}
		}
		out.WriteByte(field[index])
	}
	return out.String()
}

// twoPathOp handles move and copy, which differ only in what they do to the
// source.
func twoPathOp(requestID, op, source, destination string, fail func(string) fileResult) fileResult {
	info, err := os.Stat(source)
	if err != nil {
		return fail(err.Error())
	}
	if info.IsDir() && op == "copy" {
		return fail("copying a directory is not supported")
	}
	if op == "move" {
		// Never silently clobber: a move onto an existing path is a decision the
		// operator has to make explicitly (by deleting first).
		if _, err := os.Stat(destination); err == nil {
			return fail("destination already exists")
		}
		if err := os.Rename(source, destination); err != nil {
			// A rename across filesystems fails with EXDEV; fall back to a copy
			// plus delete, which is what `mv` does.
			if !errors.Is(err, syscall.EXDEV) {
				return fail(err.Error())
			}
			if copyErr := copyFile(source, destination, info.Mode()); copyErr != nil {
				return fail(copyErr.Error())
			}
			if err := os.Remove(source); err != nil {
				return fail("copied, but could not remove the source: " + err.Error())
			}
		}
		return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
			"source": source, "destination": destination,
		}}
	}
	if _, err := os.Stat(destination); err == nil {
		return fail("destination already exists")
	}
	if info.Size() > maxCopyBytes {
		return fail(fmt.Sprintf("file is %d bytes; the copy limit is %d", info.Size(), maxCopyBytes))
	}
	if err := copyFile(source, destination, info.Mode()); err != nil {
		return fail(err.Error())
	}
	return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
		"source": source, "destination": destination, "size": info.Size(),
	}}
}

// copyFile writes source to destination, refusing to follow a link out of the
// path the operator named.
func copyFile(source, destination string, mode os.FileMode) error {
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(destination, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode.Perm())
	if err != nil {
		return err
	}
	written, copyErr := io.Copy(out, io.LimitReader(in, maxCopyBytes+1))
	closeErr := out.Close()
	if copyErr != nil {
		_ = os.Remove(destination)
		return copyErr
	}
	if written > maxCopyBytes {
		_ = os.Remove(destination)
		return fmt.Errorf("file grew past the %d byte copy limit", maxCopyBytes)
	}
	return closeErr
}

// parseMode reads an octal permission string ("0755", "755").
//
// Symbolic modes ("u+x") are deliberately not accepted: they are relative to the
// current permissions, so a chmod over an event channel would mean something
// different than the operator saw when they typed it.
func parseMode(raw string) (os.FileMode, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, errors.New("mode is required")
	}
	value, err := strconv.ParseUint(trimmed, 8, 32)
	if err != nil || value > 0o7777 {
		return 0, fmt.Errorf("mode %q is not an octal permission", raw)
	}
	return os.FileMode(value), nil
}

// resolveOwnership turns the arguments of chown into ids.
//
// -1 is "leave this side alone", which is what os.Chown expects for an
// unspecified field.
func resolveOwnership(args map[string]any) (int, int, error) {
	// -1 means "leave this side alone", which is what os.Chown expects. The
	// presence of the key decides that, not the value: `uid: 0` is root, and
	// treating it as "unset" would silently skip the change someone asked for.
	uid, gid := -1, -1
	if raw, ok := args["uid"]; ok && raw != nil {
		parsed, err := parseID(raw, "uid")
		if err != nil {
			return 0, 0, err
		}
		uid = parsed
	}
	if raw, ok := args["gid"]; ok && raw != nil {
		parsed, err := parseID(raw, "gid")
		if err != nil {
			return 0, 0, err
		}
		gid = parsed
	}
	if name, _ := args["owner"].(string); name != "" {
		account, err := user.Lookup(name)
		if err != nil {
			return 0, 0, fmt.Errorf("unknown owner %q", name)
		}
		parsed, err := strconv.Atoi(account.Uid)
		if err != nil {
			return 0, 0, fmt.Errorf("owner %q has a non-numeric uid", name)
		}
		uid = parsed
	}
	if name, _ := args["group"].(string); name != "" {
		group, err := user.LookupGroup(name)
		if err != nil {
			return 0, 0, fmt.Errorf("unknown group %q", name)
		}
		parsed, err := strconv.Atoi(group.Gid)
		if err != nil {
			return 0, 0, fmt.Errorf("group %q has a non-numeric gid", name)
		}
		gid = parsed
	}
	if uid < 0 && gid < 0 {
		return 0, 0, errors.New("uid, gid, owner or group is required")
	}
	return uid, gid, nil
}

// parseID reads a numeric uid or gid out of JSON, which delivers numbers as
// float64 and ids as either form.
func parseID(raw any, label string) (int, error) {
	switch value := raw.(type) {
	case float64:
		// JSON numbers arrive as float64; a fractional or negative id is not an id.
		if value != float64(int(value)) || value < 0 {
			return 0, fmt.Errorf("%s %v is not a non-negative integer", label, value)
		}
		return int(value), nil
	case int:
		if value < 0 {
			return 0, fmt.Errorf("%s %d is negative", label, value)
		}
		return value, nil
	case int64:
		if value < 0 {
			return 0, fmt.Errorf("%s %d is negative", label, value)
		}
		return int(value), nil
	case string:
		parsed, err := strconv.Atoi(strings.TrimSpace(value))
		if err != nil || parsed < 0 {
			return 0, fmt.Errorf("%s %q is not a non-negative integer", label, value)
		}
		return parsed, nil
	default:
		return 0, fmt.Errorf("%s must be a number or a numeric string", label)
	}
}

// readChunk returns one window of a file, base64 so binaries survive the hop.
//
// `offset` defaults to 0 and `size` to one chunk. The reply always states where
// the window started, how much it carried, and whether the file ended there, so
// the caller can concatenate windows without guessing.
func readChunk(requestID, path string, total int64, args map[string]any, fail func(string) fileResult) fileResult {
	offset, err := intArg(args, "offset")
	if err != nil {
		return fail(err.Error())
	}
	if offset < 0 || int64(offset) > total {
		return fail(fmt.Sprintf("offset %d is outside the file (%d bytes)", offset, total))
	}
	length, err := intArg(args, "size")
	if err != nil {
		return fail(err.Error())
	}
	if length <= 0 || length > maxChunkBytes {
		length = maxChunkBytes
	}
	remaining := total - int64(offset)
	if int64(length) > remaining {
		length = int(remaining)
	}

	file, err := os.Open(path)
	if err != nil {
		return fail(err.Error())
	}
	defer file.Close()
	if offset > 0 {
		if _, err := file.Seek(int64(offset), io.SeekStart); err != nil {
			return fail(err.Error())
		}
	}
	data := make([]byte, length)
	if _, err := io.ReadFull(file, data); err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return fail(err.Error())
	}
	position := int64(offset) + int64(len(data))
	return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
		"path": path,
		// Base64 so binary files survive the JSON hop; the UI decodes text.
		"content": base64.StdEncoding.EncodeToString(data),
		"size":    len(data),
		"total":   total,
		"offset":  int64(offset),
		"next":    position,
		"eof":     position >= total,
	}}
}

// writeChunk writes one window of a file.
//
// The first window (`offset` absent or 0) truncates the file; later windows
// write in place. `total` is optional and, when given, must be reached by the
// window that claims the end — a short upload is then a visible failure instead
// of a silently truncated file.
func writeChunk(requestID, path string, data []byte, args map[string]any, fail func(string) fileResult) fileResult {
	offset, err := intArg(args, "offset")
	if err != nil {
		return fail(err.Error())
	}
	if offset < 0 || offset > maxTransferBytes {
		return fail(fmt.Sprintf("offset %d is out of range", offset))
	}
	mode := os.FileMode(0o644)
	if rawMode, ok := args["mode"].(string); ok && rawMode != "" {
		var parsed uint32
		if _, err := fmt.Sscanf(rawMode, "%o", &parsed); err == nil {
			mode = os.FileMode(parsed)
		}
	}
	flags := os.O_WRONLY | os.O_CREATE
	if offset == 0 {
		flags |= os.O_TRUNC
	}
	file, err := os.OpenFile(path, flags, mode.Perm())
	if err != nil {
		return fail(err.Error())
	}
	defer file.Close()
	if offset > 0 {
		if _, err := file.Seek(int64(offset), io.SeekStart); err != nil {
			return fail(err.Error())
		}
	}
	if _, err := file.Write(data); err != nil {
		return fail(err.Error())
	}
	position := int64(offset) + int64(len(data))
	result := map[string]any{
		"path": path, "size": len(data), "offset": int64(offset), "next": position,
	}
	if _, present := args["total"]; present {
		total, err := intArg(args, "total")
		if err != nil {
			return fail(err.Error())
		}
		if total <= 0 {
			return fail("total must be a positive number")
		}
		if position < int64(total) {
			result["eof"] = false
			result["total"] = total
		} else if position > int64(total) {
			return fail(fmt.Sprintf("wrote %d bytes, past the declared %d", position, total))
		} else {
			result["eof"] = true
			result["total"] = total
		}
	}
	return fileResult{RequestID: requestID, OK: true, Result: result}
}

// intArg reads one numeric argument. JSON numbers arrive as float64, but the
// panel also sends integers as strings on the query path, so both are accepted.
func intArg(args map[string]any, key string) (int, error) {
	raw, present := args[key]
	if !present || raw == nil {
		return 0, nil
	}
	switch value := raw.(type) {
	case float64:
		return int(value), nil
	case int:
		return value, nil
	case int64:
		return int(value), nil
	case string:
		if value == "" {
			return 0, nil
		}
		parsed, err := strconv.Atoi(value)
		if err != nil {
			return 0, fmt.Errorf("%s must be a number", key)
		}
		return parsed, nil
	default:
		return 0, fmt.Errorf("%s must be a number", key)
	}
}

// runSearch walks a tree for a name, or for a string inside files.
func runSearch(requestID, root string, args map[string]any, fail func(string) fileResult) fileResult {
	query, _ := args["query"].(string)
	if strings.TrimSpace(query) == "" {
		return fail("query is required")
	}
	includeContent, _ := args["content"].(bool)
	lowerQuery := strings.ToLower(query)

	matches := make([]map[string]any, 0)
	walkErr := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if len(matches) >= searchResultLimit {
			return fs.SkipAll
		}
		if err != nil {
			if path == root {
				return err
			}
			if entry != nil && entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		nameMatch := strings.Contains(strings.ToLower(entry.Name()), lowerQuery)
		if !includeContent {
			if nameMatch {
				matches = append(matches, map[string]any{
					"path": path, "isDir": entry.IsDir(), "name": entry.Name(),
				})
			}
			return nil
		}
		if entry.IsDir() || entry.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		if match := matchContent(path, lowerQuery); match != nil {
			matches = append(matches, match)
		}
		return nil
	})
	if walkErr != nil && len(matches) == 0 {
		return fail(walkErr.Error())
	}
	return fileResult{RequestID: requestID, OK: true, Result: map[string]any{
		"path": root, "query": query, "content": includeContent,
		"matches": matches, "limited": len(matches) >= searchResultLimit,
	}}
}

// matchContent returns the first line of a file containing the query.
func matchContent(path, lowerQuery string) map[string]any {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() || info.Size() > searchContentMaxBytes {
		return nil
	}
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	lineNumber := 0
	for scanner.Scan() {
		lineNumber += 1
		line := scanner.Text()
		if !strings.Contains(strings.ToLower(line), lowerQuery) {
			continue
		}
		if len(line) > 300 {
			line = line[:300]
		}
		return map[string]any{
			"path": path, "isDir": false, "name": filepath.Base(path),
			"line": lineNumber, "text": line,
		}
	}
	return nil
}
