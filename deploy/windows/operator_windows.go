//go:build windows

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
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
	if _, err := os.Lstat(shim); errors.Is(err, os.ErrNotExist) {
		err = copyExecutable(full, shim)
		if err != nil {
			return err
		}
	} else if err != nil {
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
	source, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	destination, err := windows.UTF16PtrFromString(filepath.Join(p.Release, "current.json"))
	if err != nil {
		return err
	}
	if err := windows.MoveFileEx(source, destination, windows.MOVEFILE_WRITE_THROUGH|windows.MOVEFILE_REPLACE_EXISTING); err != nil {
		return err
	}
	return setMachinePath(p.Release)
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
	destination, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0755)
	if err != nil {
		return err
	}
	_, copied := io.Copy(destination, source)
	if copied == nil {
		copied = destination.Sync()
	}
	return errors.Join(copied, destination.Close())
}

func runOperator(args []string) (int, error) {
	p, err := systemPaths()
	if err != nil {
		return 1, err
	}
	pointer, err := os.ReadFile(filepath.Join(p.Release, "current.json"))
	if err != nil {
		return 1, err
	}
	var active activeRelease
	if err := json.Unmarshal(pointer, &active); err != nil || !buildID.MatchString(active.BuildID) {
		return 1, errors.New("invalid active supervisor build")
	}
	if len(args) > 0 && args[0] != "--help" && !(len(args) == 2 && args[1] == "--help") &&
		!windows.GetCurrentProcessToken().IsElevated() {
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
	if err := command.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return exit.ExitCode(), nil
		}
		return 1, fmt.Errorf("start installed Node: %w", err)
	}
	return 0, nil
}
