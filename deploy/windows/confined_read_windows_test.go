//go:build windows

package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

type confinedWriter func([]byte) (int, error)

func (w confinedWriter) Write(p []byte) (int, error) {
	return w(p)
}

func TestRunConfinedReadWindows(t *testing.T) {
	if align := unsafe.Alignof(winBasicFileInfo{}); align < 8 {
		t.Fatalf("winBasicFileInfo alignment must be at least 8 bytes for FILE_BASIC_INFO, got %d", align)
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	sub := filepath.Join(root, "sub")
	if err := os.MkdirAll(sub, 0o700); err != nil {
		t.Fatal(err)
	}
	payload := []byte("hello confined windows")
	file := filepath.Join(sub, "note.txt")
	if err := os.WriteFile(file, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	modified := time.Unix(978307200, 0)
	if err := os.Chtimes(file, modified, modified); err != nil {
		t.Fatal(err)
	}

	h, info, err := openNoReparseDir(root)
	if err != nil {
		t.Fatal(err)
	}
	dev := strconv.FormatUint(uint64(info.VolumeSerialNumber), 10)
	ino := strconv.FormatUint(winFileIndex(&info), 10)
	_ = os.NewFile(uintptr(h), "root").Close()

	var stdout, stderr bytes.Buffer
	code := runConfinedRead([]string{root, dev, ino, "sub/note.txt", "1024", "1"}, &stdout, &stderr)
	if code != 0 {
		t.Fatalf("expected exit 0, got %d (%q)", code, stderr.String())
	}
	if !bytes.Equal(stdout.Bytes(), payload) {
		t.Fatalf("unexpected payload %q", stdout.Bytes())
	}
	var meta map[string]string
	if err := json.Unmarshal(stderr.Bytes(), &meta); err != nil {
		t.Fatalf("invalid metadata JSON: %v", err)
	}
	if meta["size"] != strconv.Itoa(len(payload)) {
		t.Fatalf("unexpected size %q", meta["size"])
	}
	changed, err := strconv.ParseInt(meta["ctimeNs"], 10, 64)
	if err != nil || changed <= modified.UnixNano() || meta["mtimeNs"] != strconv.FormatInt(modified.UnixNano(), 10) {
		t.Fatalf("expected NTFS change time and the original mtime, got %v", meta)
	}

	junction := filepath.Join(root, "alias")
	if output, err := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", junction, sub).CombinedOutput(); err != nil {
		t.Fatalf("create junction: %v: %s", err, output)
	}
	if err := os.Symlink(file, filepath.Join(root, "leaf-link")); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name  string
		code  int
		token string
	}{
		{"absent", confinedExitNotFound, "not_found"},
		{"sub", confinedExitNotRegular, "not_regular"},
		{"alias/note.txt", confinedExitSymlink, "symlink"},
		{"leaf-link", confinedExitSymlink, "symlink"},
	} {
		stdout.Reset()
		stderr.Reset()
		got := runConfinedRead([]string{root, dev, ino, tc.name, "1024", "1"}, &stdout, &stderr)
		if got != tc.code || strings.TrimSpace(stderr.String()) != tc.token || stdout.Len() != 0 {
			t.Errorf("%s: got %d, %q and %d bytes", tc.name, got, stderr.String(), stdout.Len())
		}
	}

	stdout.Reset()
	stderr.Reset()
	code = runConfinedRead([]string{root, dev, ino, "sub/note.txt", "4", "1"}, &stdout, &stderr)
	if code != confinedExitTooLarge || strings.TrimSpace(stderr.String()) != "too_large" {
		t.Fatalf("expected too_large, got %d (%q)", code, stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	code = runConfinedRead([]string{root, dev, strconv.FormatUint(winFileIndex(&info)+1, 10), "sub/note.txt", "1024", "1"}, &stdout, &stderr)
	if code != confinedExitRootChanged || strings.TrimSpace(stderr.String()) != "root_changed" {
		t.Fatalf("expected root_changed, got %d (%q)", code, stderr.String())
	}

	hardlink := filepath.Join(sub, "link.txt")
	if err := os.Link(file, hardlink); err != nil {
		t.Fatal(err)
	}
	stdout.Reset()
	stderr.Reset()
	code = runConfinedRead([]string{root, dev, ino, "sub/link.txt", "1024", "1"}, &stdout, &stderr)
	if code != confinedExitHardlink || strings.TrimSpace(stderr.String()) != "hardlink" {
		t.Fatalf("expected hardlink, got %d (%q)", code, stderr.String())
	}
	if err := os.Remove(hardlink); err != nil {
		t.Fatal(err)
	}

	// Observe the open handles while the reader is actually streaming, then
	// mutate the file before final verification. No success metadata may follow.
	stderr.Reset()
	writer := confinedWriter(func(p []byte) (int, error) {
		for _, dir := range []string{root, sub} {
			path, err := windows.UTF16PtrFromString(dir)
			if err != nil {
				t.Fatal(err)
			}
			handle, err := windows.CreateFile(path, windows.DELETE,
				windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
				nil, windows.OPEN_EXISTING, windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
			if err == nil {
				_ = windows.CloseHandle(handle)
				t.Fatal("directory was still openable for deletion during the read")
			}
			if err != windows.ERROR_SHARING_VIOLATION {
				t.Fatalf("expected a pinned directory, got %v", err)
			}
		}
		if err := os.WriteFile(file, []byte("changed"), 0o600); err != nil {
			t.Fatal(err)
		}
		return len(p), nil
	})
	code = runConfinedRead([]string{root, dev, ino, "sub/note.txt", "1024", "1"}, writer, &stderr)
	if code != confinedExitFileChanged || strings.TrimSpace(stderr.String()) != "file_changed" {
		t.Fatalf("expected file_changed, got %d (%q)", code, stderr.String())
	}
}
