package main

import (
	"slices"
	"strings"
	"testing"
)

func TestSplitConfinedRelativePath(t *testing.T) {
	segs, ok := splitConfinedRelativePath("docs/sub/notes.txt")
	if !ok || !slices.Equal(segs, []string{"docs", "sub", "notes.txt"}) {
		t.Fatalf("expected valid path segments, got %v (%v)", segs, ok)
	}
	segs, ok = splitConfinedRelativePath("..env")
	if !ok || !slices.Equal(segs, []string{"..env"}) {
		t.Fatalf("expected ..env segment to be accepted, got %v (%v)", segs, ok)
	}

	for _, bad := range []string{
		"",
		"/etc/passwd",
		"docs/",
		"docs//notes.txt",
		".",
		"..",
		"docs/../secret.txt",
		"./notes.txt",
		"docs\\notes.txt",
		"C:/Windows/win.ini",
		"notes.txt:ads",
		"bad\x00name",
		"bad\nname",
		".git/config",
		"docs/.GiT../config",
		"dir/.git /index",
		"git~1/HEAD",
		"dir/GIT~2",
		"leaf.txt.",
		"dir /leaf",
		"dir/con",
		"aux/leaf",
		"prn.md",
		"NUL .txt",
		"com²",
		"conout$",
		"Lpt1.log",
		strings.Repeat("a", 256),
		strings.Repeat("a/", 2100) + "b",
	} {
		if _, ok := splitConfinedRelativePath(bad); ok {
			t.Errorf("expected rejection for %q", bad)
		}
	}
}

func TestParseConfinedReadArgs(t *testing.T) {
	parsed, ok := parseConfinedReadArgs([]string{
		`C:\workspace`, "12345", "67890", "dir/file.txt", "1048576", "1",
	})
	if !ok {
		t.Fatal("expected valid confined read args")
	}
	if parsed.rootDir != `C:\workspace` || parsed.expectedDev != 12345 ||
		parsed.expectedIno != 67890 || parsed.maxBytes != 1048576 ||
		!parsed.requireSingleLink || !slices.Equal(parsed.segments, []string{"dir", "file.txt"}) {
		t.Fatalf("unexpected parsed args: %+v", parsed)
	}

	for _, bad := range [][]string{
		{"only", "two"},
		{"", "1", "2", "a.txt", "10", "1"},
		{`C:\ws`, "-1", "2", "a.txt", "10", "1"},
		{`C:\ws`, "1", "abc", "a.txt", "10", "1"},
		{`C:\ws`, "1", "2", "../a.txt", "10", "1"},
		{`C:\ws`, "1", "2", "a.txt", "999999999999999999999999", "1"},
		{`C:\ws`, "1", "2", "a.txt", "10", "2"},
	} {
		if _, ok := parseConfinedReadArgs(bad); ok {
			t.Errorf("expected rejection for args %v", bad)
		}
	}
}

func TestFormatConfinedMeta(t *testing.T) {
	got := formatConfinedMeta(7, 42, 128, 1000, 2000)
	want := "{\"dev\":\"7\",\"ino\":\"42\",\"size\":\"128\",\"mtimeNs\":\"1000\",\"ctimeNs\":\"2000\"}\n"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}
