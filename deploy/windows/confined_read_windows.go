//go:build windows

package main

import (
	"errors"
	"io"
	"math"
	"path/filepath"

	"golang.org/x/sys/windows"
)

func winFileIndex(info *windows.ByHandleFileInformation) uint64 {
	return (uint64(info.FileIndexHigh) << 32) | uint64(info.FileIndexLow)
}

func winFileSize(info *windows.ByHandleFileInformation) uint64 {
	return (uint64(info.FileSizeHigh) << 32) | uint64(info.FileSizeLow)
}

func classifyWinOpenError(err error) (int, string) {
	switch {
	case errors.Is(err, windows.ERROR_FILE_NOT_FOUND),
		errors.Is(err, windows.ERROR_PATH_NOT_FOUND),
		errors.Is(err, windows.ERROR_INVALID_NAME),
		errors.Is(err, windows.ERROR_FILENAME_EXCED_RANGE),
		errors.Is(err, windows.ERROR_DIRECTORY):
		return confinedExitNotFound, "not_found"
	case errors.Is(err, windows.ERROR_ACCESS_DENIED),
		errors.Is(err, windows.ERROR_SHARING_VIOLATION):
		return confinedExitAccess, "access"
	default:
		return confinedExitIO, "io"
	}
}

func openNoReparseDir(dirPath string) (windows.Handle, windows.ByHandleFileInformation, error) {
	ptr, err := windows.UTF16PtrFromString(dirPath)
	if err != nil {
		return windows.InvalidHandle, windows.ByHandleFileInformation{}, err
	}
	handle, err := windows.CreateFile(
		ptr,
		windows.FILE_LIST_DIRECTORY|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return windows.InvalidHandle, windows.ByHandleFileInformation{}, err
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		_ = windows.CloseHandle(handle)
		return windows.InvalidHandle, windows.ByHandleFileInformation{}, err
	}
	return handle, info, nil
}

func matchesDirIdentity(info *windows.ByHandleFileInformation, expectedDev uint32, expectedIno uint64) bool {
	return info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 &&
		info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 &&
		info.VolumeSerialNumber == expectedDev &&
		winFileIndex(info) == expectedIno
}

type pinnedWinDir struct {
	path string
	dev  uint32
	ino  uint64
}

func runConfinedRead(rawArgs []string, stdout, stderr io.Writer) int {
	args, ok := parseConfinedReadArgs(rawArgs)
	if !ok || !filepath.IsAbs(args.rootDir) || args.expectedDev > math.MaxUint32 {
		return writeConfinedToken(stderr, confinedExitInvalidArgs, "invalid_args")
	}
	expectedDev := uint32(args.expectedDev)

	rootHandle, rootInfo, err := openNoReparseDir(args.rootDir)
	if err != nil {
		return writeConfinedToken(stderr, confinedExitRootChanged, "root_changed")
	}
	defer windows.CloseHandle(rootHandle)
	if !matchesDirIdentity(&rootInfo, expectedDev, args.expectedIno) {
		return writeConfinedToken(stderr, confinedExitRootChanged, "root_changed")
	}

	var parentHandles []windows.Handle
	defer func() {
		for i := len(parentHandles) - 1; i >= 0; i-- {
			_ = windows.CloseHandle(parentHandles[i])
		}
	}()
	pinned := make([]pinnedWinDir, 0, len(args.segments))
	pinned = append(pinned, pinnedWinDir{path: args.rootDir, dev: expectedDev, ino: args.expectedIno})

	cursor := args.rootDir
	for _, seg := range args.segments[:len(args.segments)-1] {
		cursor = filepath.Join(cursor, seg)
		dirHandle, dirInfo, openErr := openNoReparseDir(cursor)
		if openErr != nil {
			code, token := classifyWinOpenError(openErr)
			return writeConfinedToken(stderr, code, token)
		}
		parentHandles = append(parentHandles, dirHandle)
		if dirInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return writeConfinedToken(stderr, confinedExitSymlink, "symlink")
		}
		if dirInfo.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			return writeConfinedToken(stderr, confinedExitNotFound, "not_found")
		}
		pinned = append(pinned, pinnedWinDir{
			path: cursor,
			dev:  dirInfo.VolumeSerialNumber,
			ino:  winFileIndex(&dirInfo),
		})
	}

	leafPath := filepath.Join(cursor, args.segments[len(args.segments)-1])
	leafPtr, err := windows.UTF16PtrFromString(leafPath)
	if err != nil {
		return writeConfinedToken(stderr, confinedExitInvalidArgs, "invalid_args")
	}
	leafHandle, err := windows.CreateFile(
		leafPtr,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		code, token := classifyWinOpenError(err)
		return writeConfinedToken(stderr, code, token)
	}
	defer windows.CloseHandle(leafHandle)

	fileType, err := windows.GetFileType(leafHandle)
	if err != nil || fileType != windows.FILE_TYPE_DISK {
		return writeConfinedToken(stderr, confinedExitNotRegular, "not_regular")
	}

	var before windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(leafHandle, &before); err != nil {
		code, token := classifyWinOpenError(err)
		return writeConfinedToken(stderr, code, token)
	}
	if before.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return writeConfinedToken(stderr, confinedExitSymlink, "symlink")
	}
	if before.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
		return writeConfinedToken(stderr, confinedExitNotRegular, "not_regular")
	}
	if args.requireSingleLink && before.NumberOfLinks != 1 {
		return writeConfinedToken(stderr, confinedExitHardlink, "hardlink")
	}
	expectedSize := winFileSize(&before)
	if expectedSize > args.maxBytes {
		return writeConfinedToken(stderr, confinedExitTooLarge, "too_large")
	}

	buf := make([]byte, confinedReadChunkLen)
	var total uint64
	for {
		var n uint32
		readErr := windows.ReadFile(leafHandle, buf, &n, nil)
		if n > 0 {
			un := uint64(n)
			if un > args.maxBytes-total {
				return writeConfinedToken(stderr, confinedExitTooLarge, "too_large")
			}
			if un > expectedSize-total {
				return writeConfinedToken(stderr, confinedExitFileChanged, "file_changed")
			}
			if _, writeErr := stdout.Write(buf[:n]); writeErr != nil {
				return writeConfinedToken(stderr, confinedExitIO, "io")
			}
			total += un
		}
		if readErr != nil {
			if errors.Is(readErr, windows.ERROR_HANDLE_EOF) {
				break
			}
			return writeConfinedToken(stderr, confinedExitIO, "io")
		}
		if n == 0 {
			break
		}
	}

	if total != expectedSize {
		return writeConfinedToken(stderr, confinedExitFileChanged, "file_changed")
	}

	var after windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(leafHandle, &after); err != nil {
		return writeConfinedToken(stderr, confinedExitFileChanged, "file_changed")
	}
	if after.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 ||
		after.VolumeSerialNumber != before.VolumeSerialNumber ||
		winFileIndex(&after) != winFileIndex(&before) ||
		winFileSize(&after) != expectedSize ||
		after.LastWriteTime != before.LastWriteTime ||
		after.CreationTime != before.CreationTime {
		return writeConfinedToken(stderr, confinedExitFileChanged, "file_changed")
	}
	if args.requireSingleLink && after.NumberOfLinks != 1 {
		return writeConfinedToken(stderr, confinedExitHardlink, "hardlink")
	}

	for i, dir := range pinned {
		checkHandle, checkInfo, checkErr := openNoReparseDir(dir.path)
		if checkErr != nil {
			if i == 0 {
				return writeConfinedToken(stderr, confinedExitRootChanged, "root_changed")
			}
			return writeConfinedToken(stderr, confinedExitFileChanged, "file_changed")
		}
		_ = windows.CloseHandle(checkHandle)
		if !matchesDirIdentity(&checkInfo, dir.dev, dir.ino) {
			if i == 0 {
				return writeConfinedToken(stderr, confinedExitRootChanged, "root_changed")
			}
			return writeConfinedToken(stderr, confinedExitFileChanged, "file_changed")
		}
	}

	mtimeNs := after.LastWriteTime.Nanoseconds()
	if _, err := io.WriteString(stderr, formatConfinedMeta(
		uint64(after.VolumeSerialNumber),
		winFileIndex(&after),
		expectedSize,
		mtimeNs,
		mtimeNs,
	)); err != nil {
		return confinedExitIO
	}
	return 0
}
