package main

import (
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
)

const (
	confinedExitInvalidArgs = 1
	confinedExitNotFound    = 2
	confinedExitSymlink     = 3
	confinedExitNotRegular  = 4
	confinedExitHardlink    = 5
	confinedExitTooLarge    = 6
	confinedExitRootChanged = 7
	confinedExitFileChanged = 8
	confinedExitAccess      = 9
	confinedExitIO          = 10

	confinedMaxRelPath   = 4096
	confinedReadChunkLen = 64 * 1024
)

type confinedReadArgs struct {
	rootDir           string
	expectedDev       uint64
	expectedIno       uint64
	segments          []string
	maxBytes          uint64
	requireSingleLink bool
}

func parseConfinedUint64(raw string) (uint64, bool) {
	if raw == "" {
		return 0, false
	}
	for i := 0; i < len(raw); i++ {
		if raw[i] < '0' || raw[i] > '9' {
			return 0, false
		}
	}
	v, err := strconv.ParseUint(raw, 10, 64)
	if err != nil {
		return 0, false
	}
	return v, true
}

// Keep the native boundary independent of the Web and Supervisor validators.
var windowsDevice = regexp.MustCompile(`(?i)^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)`)
var gitDirectory = regexp.MustCompile(`(?i)^(?:\.git|git~[0-9]{1,4})$`)

func splitConfinedRelativePath(rel string) ([]string, bool) {
	if rel == "" || len(rel) > confinedMaxRelPath || rel[0] == '/' {
		return nil, false
	}
	for i := 0; i < len(rel); i++ {
		c := rel[i]
		if c <= 0x1f || c == 0x7f || c == '\\' || c == ':' {
			return nil, false
		}
	}
	segments := strings.Split(rel, "/")
	for _, seg := range segments {
		if seg == "" || len(seg) > 255 || strings.HasSuffix(seg, ".") || strings.HasSuffix(seg, " ") ||
			windowsDevice.MatchString(seg) || gitDirectory.MatchString(seg) {
			return nil, false
		}
	}
	return segments, true
}

func parseConfinedReadArgs(args []string) (confinedReadArgs, bool) {
	if len(args) != 6 || args[0] == "" {
		return confinedReadArgs{}, false
	}
	for i := 0; i < len(args[0]); i++ {
		if args[0][i] == 0 {
			return confinedReadArgs{}, false
		}
	}
	dev, ok := parseConfinedUint64(args[1])
	if !ok {
		return confinedReadArgs{}, false
	}
	ino, ok := parseConfinedUint64(args[2])
	if !ok {
		return confinedReadArgs{}, false
	}
	segments, ok := splitConfinedRelativePath(args[3])
	if !ok {
		return confinedReadArgs{}, false
	}
	maxBytes, ok := parseConfinedUint64(args[4])
	if !ok {
		return confinedReadArgs{}, false
	}
	var requireSingleLink bool
	switch args[5] {
	case "1":
		requireSingleLink = true
	case "0":
		requireSingleLink = false
	default:
		return confinedReadArgs{}, false
	}
	return confinedReadArgs{
		rootDir:           args[0],
		expectedDev:       dev,
		expectedIno:       ino,
		segments:          segments,
		maxBytes:          maxBytes,
		requireSingleLink: requireSingleLink,
	}, true
}

func writeConfinedToken(stderr io.Writer, code int, token string) int {
	_, _ = fmt.Fprintf(stderr, "%s\n", token)
	return code
}

func formatConfinedMeta(dev, ino, size uint64, mtimeNs, ctimeNs int64) string {
	return fmt.Sprintf(
		"{\"dev\":\"%d\",\"ino\":\"%d\",\"size\":\"%d\",\"mtimeNs\":\"%d\",\"ctimeNs\":\"%d\"}\n",
		dev, ino, size, mtimeNs, ctimeNs,
	)
}
