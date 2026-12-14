//go:build windows

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

var buildID = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

type activeRelease struct {
	BuildID string `json:"buildId"`
}

func activateRelease(p paths, build string) error {
	if !buildID.MatchString(build) {
		return errors.New("invalid installed build ID")
	}
	full, err := os.Executable()
	if err != nil {
		return err
	}
	expected := filepath.Join(p.Release, "releases", build, "runtime", "maister-supervisor-native.exe")
	if !strings.EqualFold(full, expected) {
		return errors.New("only the verified installed build can activate its launcher")
	}
	shim := filepath.Join(p.Release, "maister-supervisor.exe")
	if err := copyExecutable(full, shim); err != nil {
		return err
	}
	staged, err := os.CreateTemp(p.Release, ".current-*.json")
	if err != nil {
		return err
	}
	path := staged.Name()
	defer os.Remove(path)
	err = json.NewEncoder(staged).Encode(activeRelease{build})
	if err == nil {
		err = staged.Sync()
	}
	closeErr := staged.Close()
	if err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	if err := publishFile(path, filepath.Join(p.Release, "current.json")); err != nil {
		return err
	}
	return setMachinePath(p.Release)
}

var objectName = regexp.MustCompile(`(?i)^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.[0-9]+$`)

func publishObject(source, target string) error {
	dir := filepath.Dir(target)
	if !filepath.IsAbs(target) || filepath.Base(dir) != "runtime-objects" ||
		filepath.Dir(source) != dir || !objectName.MatchString(filepath.Base(target)) {
		return errors.New("invalid runtime object destination")
	}
	generation := filepath.Ext(target)
	upgrade, ok := strings.CutSuffix(filepath.Base(source), ".upgrade")
	if source != target+".tmp" && source != target+generation+".partial" && source != target+".part" &&
		!(ok && buildID.MatchString(upgrade)) {
		return errors.New("invalid runtime object staging name")
	}
	resolved, err := filepath.EvalSymlinks(source)
	if err != nil || !strings.EqualFold(resolved, source) {
		return errors.New("runtime object staging path redirected")
	}
	name, err := windows.UTF16PtrFromString(source)
	if err != nil {
		return err
	}
	attrs, err := windows.GetFileAttributes(name)
	if err != nil || attrs&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
		return errors.New("runtime object staging file unavailable")
	}
	return publishFile(source, target)
}

func publishFile(path, target string) error {
	source, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	destination, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	attributes, err := windows.GetFileAttributes(destination)
	if err == nil {
		if attributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_DEVICE) != 0 {
			return errors.New("publication requires regular files")
		}
	} else if !errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
		return err
	}
	return windows.MoveFileEx(source, destination, windows.MOVEFILE_WRITE_THROUGH|windows.MOVEFILE_REPLACE_EXISTING)
}

func setMachinePath(directory string) error {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `SYSTEM\CurrentControlSet\Control\Session Manager\Environment`, registry.QUERY_VALUE|registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer key.Close()
	raw, kind, err := key.GetStringValue("Path")
	if err != nil {
		return err
	}
	for _, part := range strings.Split(raw, ";") {
		if strings.EqualFold(strings.TrimSuffix(part, "\\"), directory) {
			return nil
		}
	}
	if len(raw)+len(directory) >= 32_000 {
		return errors.New("Windows system PATH has no room for the supervisor")
	}
	if kind == registry.EXPAND_SZ {
		err = key.SetExpandStringValue("Path", raw+";"+directory)
	} else {
		err = key.SetStringValue("Path", raw+";"+directory)
	}
	if err != nil {
		return err
	}
	const broadcast = 0xffff
	const settingsChanged = 0x001a
	environment, err := windows.UTF16PtrFromString("Environment")
	if err != nil {
		return err
	}
	var messageResult uintptr
	// Shells receive the updated machine Path when newly opened.
	windows.NewLazySystemDLL("user32.dll").NewProc("SendMessageTimeoutW").Call(
		broadcast, settingsChanged, 0, uintptr(unsafe.Pointer(environment)), 2, 1000,
		uintptr(unsafe.Pointer(&messageResult)))
	return nil
}

func copyExecutable(from, to string) error {
	source, err := os.Open(from)
	if err != nil {
		return err
	}
	defer source.Close()
	destination, err := os.CreateTemp(filepath.Dir(to), ".launcher-*.exe")
	if err != nil {
		return err
	}
	defer os.Remove(destination.Name())
	_, copied := io.Copy(destination, source)
	if copied == nil {
		copied = destination.Sync()
	}
	if err := errors.Join(copied, destination.Close()); err != nil {
		return err
	}
	return publishFile(destination.Name(), to)
}

func readActiveRelease(p paths) (activeRelease, error) {
	var active activeRelease
	pointer, err := os.ReadFile(filepath.Join(p.Release, "current.json"))
	if err != nil {
		return active, err
	}
	if err := json.Unmarshal(pointer, &active); err != nil || !buildID.MatchString(active.BuildID) {
		return active, errors.New("invalid active supervisor build")
	}
	return active, nil
}

func runOperator(args []string) (int, error) {
	p, err := systemPaths()
	if err != nil {
		return 1, err
	}
	active, err := readActiveRelease(p)
	if err != nil {
		return 1, err
	}
	if len(args) > 0 && args[0] != "--help" && !(len(args) == 2 && args[1] == "--help") &&
		!windows.GetCurrentProcessToken().IsElevated() &&
		(desktopStartOrigin(args) == "" || !hasOperatorConsole() || !mediumDesktopAvailable()) {
		return 1, errors.New("open an elevated Windows terminal to manage native Supervisor services")
	}
	release := filepath.Join(p.Release, "releases", active.BuildID)
	node := filepath.Join(release, "runtime", "node.exe")
	entry := filepath.Join(release, "deploy", "maister-supervisor.mjs")
	command := exec.Command(node, append([]string{entry}, args...)...)
	command.Stdout, command.Stderr, command.Stdin = os.Stdout, os.Stderr, os.Stdin
	for _, value := range os.Environ() {
		key, _, _ := strings.Cut(value, "=")
		if !strings.EqualFold(key, "NODE_OPTIONS") && !strings.EqualFold(key, "NODE_PATH") {
			command.Env = append(command.Env, value)
		}
	}
	// Console Ctrl-C reaches both processes. Let Node restore the terminal before exiting.
	interrupt := make(chan os.Signal, 1)
	signal.Notify(interrupt, os.Interrupt)
	defer signal.Stop(interrupt)
	if err := command.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return exit.ExitCode(), nil
		}
		return 1, fmt.Errorf("start installed Node: %w", err)
	}
	return 0, nil
}
