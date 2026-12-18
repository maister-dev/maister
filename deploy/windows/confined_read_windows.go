//go:build windows

package main

import (
	"errors"
	"io"
	"math"
	"path/filepath"
	"strings"
	"unsafe"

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
	case errors.Is(err, windows.ERROR_REPARSE_POINT_ENCOUNTERED):
		return confinedExitSymlink, "symlink"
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

// Only the adopted root is opened by absolute name. The canonical path supplied
// by the Supervisor can already exceed MAX_PATH before any child is opened.
func openNoReparseDir(dirPath string) (windows.Handle, windows.ByHandleFileInformation, error) {
	dirPath = filepath.FromSlash(dirPath)
	if !strings.HasPrefix(dirPath, `\\?\`) {
		if unc, ok := strings.CutPrefix(dirPath, `\\`); ok {
			dirPath = `\\?\UNC\` + unc
		} else {
			dirPath = `\\?\` + dirPath
		}
	}
	ptr, err := windows.UTF16PtrFromString(dirPath)
	if err != nil {
		return windows.InvalidHandle, windows.ByHandleFileInformation{}, err
	}
	handle, err := windows.CreateFile(
		ptr,
		windows.FILE_LIST_DIRECTORY|windows.FILE_READ_ATTRIBUTES,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS,
		0,
	)
	if err != nil {
		return windows.InvalidHandle, windows.ByHandleFileInformation{}, err
	}
	return confinedHandleInfo(handle)
}

// FILE_OPEN_REPARSE_POINT protects the final component only. Always open a
// single validated segment relative to the handle of its verified parent.
func openConfinedChild(parent windows.Handle, segment string) (windows.Handle, windows.ByHandleFileInformation, error) {
	name, err := windows.NewNTUnicodeString(segment)
	if err != nil {
		return windows.InvalidHandle, windows.ByHandleFileInformation{}, err
	}
	attrs := windows.OBJECT_ATTRIBUTES{
		RootDirectory: parent,
		ObjectName:    name,
		Attributes:    windows.OBJ_CASE_INSENSITIVE | windows.OBJ_DONT_REPARSE,
	}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	var handle windows.Handle
	err = windows.NtCreateFile(
		&handle, windows.FILE_READ_DATA|windows.FILE_READ_ATTRIBUTES|windows.SYNCHRONIZE,
		&attrs, &windows.IO_STATUS_BLOCK{}, nil, windows.FILE_ATTRIBUTE_NORMAL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, windows.FILE_OPEN,
		windows.FILE_OPEN_REPARSE_POINT|windows.FILE_SYNCHRONOUS_IO_NONALERT, 0, 0,
	)
	if err != nil {
		if status, ok := err.(windows.NTStatus); ok {
			err = status.Errno()
		}
		return windows.InvalidHandle, windows.ByHandleFileInformation{}, err
	}
	return confinedHandleInfo(handle)
}

func confinedHandleInfo(handle windows.Handle) (windows.Handle, windows.ByHandleFileInformation, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		_ = windows.CloseHandle(handle)
		return windows.InvalidHandle, windows.ByHandleFileInformation{}, err
	}
	return handle, info, nil
}

type winBasicFileInfo struct {
	CreationTime   int64
	LastAccessTime int64
	LastWriteTime  int64
	ChangeTime     int64
	FileAttributes uint32
	_              uint32
}

func winChangeTime(handle windows.Handle) (windows.Filetime, error) {
	// FILE_BASIC_INFO exposes NTFS ChangeTime separately from LastWriteTime and
	// uses LARGE_INTEGER (8-byte aligned) fields; windows.Filetime is only 4-byte
	// aligned and fails alignment validation on Windows ARM64.
	var basic winBasicFileInfo
	err := windows.GetFileInformationByHandleEx(handle, windows.FileBasicInfo,
		(*byte)(unsafe.Pointer(&basic)), uint32(unsafe.Sizeof(basic)))
	return windows.Filetime{
		LowDateTime:  uint32(basic.ChangeTime),
		HighDateTime: uint32(uint64(basic.ChangeTime) >> 32),
	}, err
}

func matchesDirIdentity(info *windows.ByHandleFileInformation, expectedDev uint32, expectedIno uint64) bool {
	return info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT == 0 &&
		info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0 &&
		info.VolumeSerialNumber == expectedDev &&
		winFileIndex(info) == expectedIno
}

type pinnedWinDir struct {
	handle windows.Handle
	dev    uint32
	ino    uint64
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

	pinned := make([]pinnedWinDir, 0, len(args.segments)-1)
	defer func() {
		for i := len(pinned) - 1; i >= 0; i-- {
			_ = windows.CloseHandle(pinned[i].handle)
		}
	}()

	parent := rootHandle
	for _, seg := range args.segments[:len(args.segments)-1] {
		dirHandle, dirInfo, openErr := openConfinedChild(parent, seg)
		if openErr != nil {
			code, token := classifyWinOpenError(openErr)
			return writeConfinedToken(stderr, code, token)
		}
		pinned = append(pinned, pinnedWinDir{
			handle: dirHandle,
			dev:    dirInfo.VolumeSerialNumber,
			ino:    winFileIndex(&dirInfo),
		})
		if dirInfo.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return writeConfinedToken(stderr, confinedExitSymlink, "symlink")
		}
		if dirInfo.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 {
			return writeConfinedToken(stderr, confinedExitNotFound, "not_found")
		}
		parent = dirHandle
	}

	leafHandle, before, err := openConfinedChild(parent, args.segments[len(args.segments)-1])
	if err != nil {
		code, token := classifyWinOpenError(err)
		return writeConfinedToken(stderr, code, token)
	}
	defer windows.CloseHandle(leafHandle)

	if before.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return writeConfinedToken(stderr, confinedExitSymlink, "symlink")
	}

	fileType, err := windows.GetFileType(leafHandle)
	if err != nil || fileType != windows.FILE_TYPE_DISK {
		return writeConfinedToken(stderr, confinedExitNotRegular, "not_regular")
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
	changeTime, err := winChangeTime(leafHandle)
	if err != nil {
		return writeConfinedToken(stderr, confinedExitIO, "io")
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
	finalChangeTime, err := winChangeTime(leafHandle)
	if err != nil || finalChangeTime != changeTime ||
		after.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 ||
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

	rootCheck, latestRoot, err := openNoReparseDir(args.rootDir)
	if err != nil {
		return writeConfinedToken(stderr, confinedExitRootChanged, "root_changed")
	}
	_ = windows.CloseHandle(rootCheck)
	if !matchesDirIdentity(&latestRoot, expectedDev, args.expectedIno) {
		return writeConfinedToken(stderr, confinedExitRootChanged, "root_changed")
	}
	parent = rootHandle
	for i, dir := range pinned {
		checkHandle, checkInfo, checkErr := openConfinedChild(parent, args.segments[i])
		if checkErr != nil {
			return writeConfinedToken(stderr, confinedExitFileChanged, "file_changed")
		}
		_ = windows.CloseHandle(checkHandle)
		if !matchesDirIdentity(&checkInfo, dir.dev, dir.ino) {
			return writeConfinedToken(stderr, confinedExitFileChanged, "file_changed")
		}
		parent = dir.handle
	}

	if _, err := io.WriteString(stderr, formatConfinedMeta(
		uint64(after.VolumeSerialNumber),
		winFileIndex(&after),
		expectedSize,
		after.LastWriteTime.Nanoseconds(),
		finalChangeTime.Nanoseconds(),
	)); err != nil {
		return confinedExitIO
	}
	return 0
}
