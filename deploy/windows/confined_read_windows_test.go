//go:build windows

package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestRunConfinedReadWindows(t *testing.T) {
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
}
