package main

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"
)

func TestDesktopPublicCommands(t *testing.T) {
	for _, args := range [][]string{
		{"start", "--web", "https://example.test"},
		{"start", "--web=https://example.test:443/"},
	} {
		if desktopStartOrigin(args) == "" {
			t.Fatalf("interactive command rejected: %v", args)
		}
	}
	for _, args := range [][]string{
		{"start", "--web", "https://example.test", "--invitation-stdin"},
		{"start", "--web", "https://example.test?q=example"},
		{"start", "--web", "https://example.test@elsewhere.test"},
		{"start", "--web", "https://example.test:8443"},
		{"service", "stop"},
	} {
		if desktopStartOrigin(args) != "" {
			t.Fatalf("command reached desktop elevation: %v", args)
		}
	}
	if !desktopLoopbackURL("http://127.0.0.1:63410/start") ||
		desktopLoopbackURL("http://127.0.0.1:63410/start?code=fixture") ||
		desktopLoopbackURL("http://127.0.0.1:063410/start") ||
		desktopLoopbackURL("http://127.0.0.1.evil.test:63410/start") {
		t.Fatal("desktop opener accepted a non-canonical entry URL or rejected the expected URL")
	}
}

func TestDesktopControlFrames(t *testing.T) {
	const valid = "{\"kind\":\"candidate\"}\n"
	for _, input := range []string{valid[:len(valid)-1], "{\"kind\":\"prepare\"}\n", strings.Repeat("x", 2048) + "\n"} {
		var out bytes.Buffer
		if err := forwardDesktopFrames(&out, strings.NewReader(input), 2048, []string{"candidate"}); err == nil || out.Len() != 0 {
			t.Fatal("invalid input crossed the desktop control channel")
		}
	}
	var out bytes.Buffer
	if err := forwardDesktopFrames(&out, strings.NewReader(valid), 2048, []string{"candidate"}); err != nil || out.String() != valid {
		t.Fatal("valid private control frame was not relayed")
	}
}

func TestDesktopSocketOwnerUsesExactReverseTuple(t *testing.T) {
	entry := make([]byte, 24)
	binary.LittleEndian.PutUint32(entry[0:4], 5)
	binary.BigEndian.PutUint32(entry[4:8], 0x7f000001)
	binary.BigEndian.PutUint16(entry[8:10], 50622)
	binary.BigEndian.PutUint32(entry[12:16], 0x7f000001)
	binary.BigEndian.PutUint16(entry[16:18], 53132)
	binary.LittleEndian.PutUint32(entry[20:24], 1729)
	first := append([]byte{1, 0, 0, 0}, entry...)
	duplicate := append(append([]byte{2, 0, 0, 0}, entry...), entry...)
	if desktopSocketOwner(first, 50622, 53132) != 1729 || desktopSocketOwner(first, 53132, 50622) != 0 ||
		desktopSocketOwner(duplicate, 50622, 53132) != 0 || desktopSocketOwner(first[:20], 50622, 53132) != 0 {
		t.Fatal("socket peer requires one intact established loopback tuple in the expected direction")
	}
}
