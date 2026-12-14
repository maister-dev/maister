package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"slices"
	"strconv"
	"strings"
)

func desktopStartOrigin(args []string) string {
	var origin string
	switch {
	case len(args) == 3 && args[0] == "start" && args[1] == "--web":
		origin = args[2]
	case len(args) == 2 && args[0] == "start" && strings.HasPrefix(args[1], "--web="):
		origin = strings.TrimPrefix(args[1], "--web=")
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Scheme != "https" || parsed.Hostname() == "" || parsed.User != nil ||
		(parsed.Port() != "" && parsed.Port() != "443") || strings.ContainsAny(origin, "?#\t\r\n \"\\") ||
		(parsed.EscapedPath() != "" && parsed.EscapedPath() != "/") || len(origin) > 512 {
		return ""
	}
	return origin
}

func desktopPort(value string) (uint16, error) {
	port, err := strconv.ParseUint(value, 10, 16)
	if err != nil || port < 1024 || strconv.FormatUint(port, 10) != value {
		return 0, errors.New("invalid desktop loopback port")
	}
	return uint16(port), nil
}

func desktopLoopbackURL(raw string) bool {
	const prefix = "http://127.0.0.1:"
	if !strings.HasPrefix(raw, prefix) || !strings.HasSuffix(raw, "/start") {
		return false
	}
	_, err := desktopPort(strings.TrimSuffix(strings.TrimPrefix(raw, prefix), "/start"))
	return err == nil
}

func forwardDesktopFrames(dst io.Writer, src io.Reader, limit int, kinds []string) error {
	reader := bufio.NewReaderSize(src, limit)
	for {
		line, err := reader.ReadSlice('\n')
		if err != nil {
			if err == io.EOF && len(line) == 0 {
				return nil
			}
			return errors.New("incomplete or oversized desktop control frame")
		}
		var frame struct {
			Kind string `json:"kind"`
		}
		if len(line) > limit || json.Unmarshal(line, &frame) != nil || !slices.Contains(kinds, frame.Kind) {
			return errors.New("invalid desktop control frame")
		}
		if size, err := dst.Write(line); err != nil || size != len(line) {
			return errors.New("desktop control channel closed")
		}
	}
}

// GetExtendedTcpTable returns a native DWORD count followed by six-DWORD IPv4 rows.
// Addresses and the low 16 bits of each port DWORD are encoded in network byte order.
func desktopSocketOwner(table []byte, clientPort, listenerPort uint16) uint32 {
	const rowSize = 24
	if len(table) < 4 {
		return 0
	}
	count := binary.LittleEndian.Uint32(table[:4])
	if uint64(count)*rowSize > uint64(len(table)-4) {
		return 0
	}
	table = table[4:]
	var owner uint32
	for range count {
		row := table[:rowSize]
		table = table[rowSize:]
		const loopback = 0x7f000001
		const established = 5
		if binary.LittleEndian.Uint32(row[:4]) != established ||
			binary.BigEndian.Uint32(row[4:8]) != loopback || binary.BigEndian.Uint32(row[12:16]) != loopback ||
			binary.BigEndian.Uint16(row[8:10]) != clientPort || binary.BigEndian.Uint16(row[16:18]) != listenerPort {
			continue
		}
		if owner != 0 {
			return 0
		}
		owner = binary.LittleEndian.Uint32(row[20:24])
		if owner == 0 {
			return 0
		}
	}
	return owner
}
