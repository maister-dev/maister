//go:build windows

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

const (
	mediumIntegrity = 0x2000
	highIntegrity   = 0x3000
	systemIntegrity = 0x4000
	desktopMaximum  = 12 * time.Minute
)

var (
	toController   = []string{"attachment", "candidate", "presentation", "interrupt"}
	fromController = []string{"prepare", "present", "binding", "complete", "failed"}
	shellExecuteEx = windows.NewLazySystemDLL("shell32.dll").NewProc("ShellExecuteExW")
	getTCPTable    = windows.NewLazySystemDLL("iphlpapi.dll").NewProc("GetExtendedTcpTable")
)

type desktopPrincipal struct {
	user, logon        *windows.SID
	session, integrity uint32
	elevated           bool
}

func tokenDesktopPrincipal(token windows.Token) (desktopPrincipal, error) {
	var value desktopPrincipal
	var size uint32
	user, err := token.GetTokenUser()
	if err != nil {
		return value, err
	}
	groups, err := token.GetTokenGroups()
	if err != nil {
		return value, err
	}
	for _, group := range groups.AllGroups() {
		if group.Attributes&windows.SE_GROUP_LOGON_ID == windows.SE_GROUP_LOGON_ID {
			value.logon = group.Sid
			break
		}
	}
	if value.logon == nil {
		return value, errors.New("desktop token lacks a logon principal")
	}
	value.user = user.User.Sid
	if err := windows.GetTokenInformation(token, windows.TokenSessionId, (*byte)(unsafe.Pointer(&value.session)), 4, &size); err != nil {
		return desktopPrincipal{}, err
	}
	err = windows.GetTokenInformation(token, windows.TokenIntegrityLevel, nil, 0, &size)
	if !errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) || size > 4096 || size < uint32(unsafe.Sizeof(windows.Tokenmandatorylabel{})) {
		return desktopPrincipal{}, errors.New("invalid desktop token integrity information")
	}
	info := make([]byte, size)
	if err := windows.GetTokenInformation(token, windows.TokenIntegrityLevel, &info[0], size, &size); err != nil {
		return desktopPrincipal{}, err
	}
	sid := (*windows.Tokenmandatorylabel)(unsafe.Pointer(&info[0])).Label.Sid
	if sid == nil || !sid.IsValid() || sid.SubAuthorityCount() == 0 {
		return desktopPrincipal{}, errors.New("invalid desktop token integrity SID")
	}
	value.integrity = sid.SubAuthority(uint32(sid.SubAuthorityCount()) - 1)
	value.elevated = token.IsElevated()
	runtime.KeepAlive(info)
	return value, nil
}

func (p desktopPrincipal) sameDesktop(other desktopPrincipal) bool {
	return p.session != 0 && p.session == other.session && p.user.Equals(other.user) && p.logon.Equals(other.logon)
}

func (p desktopPrincipal) localConsole() bool {
	return p.session != 0 && p.session == windows.WTSGetActiveConsoleSessionId()
}

func (p desktopPrincipal) medium() bool {
	return p.localConsole() && !p.elevated && p.integrity >= mediumIntegrity && p.integrity < highIntegrity
}

func desktopTokensMatch(elevated windows.Token, high, medium desktopPrincipal) bool {
	if !high.localConsole() || !high.elevated || high.integrity < highIntegrity || high.integrity >= systemIntegrity || !medium.medium() {
		return false
	}
	if high.sameDesktop(medium) {
		return true
	}
	linked, err := elevated.GetLinkedToken()
	if err != nil {
		return false
	}
	defer linked.Close()
	peer, err := tokenDesktopPrincipal(linked)
	return err == nil && peer.medium() && peer.sameDesktop(medium)
}

func hasOperatorConsole() bool {
	var mode uint32
	for _, kind := range []uint32{windows.STD_INPUT_HANDLE, windows.STD_ERROR_HANDLE} {
		handle, err := windows.GetStdHandle(kind)
		if err != nil || windows.GetConsoleMode(handle, &mode) != nil {
			return false
		}
	}
	return true
}

func mediumDesktopAvailable() bool {
	value, err := tokenDesktopPrincipal(windows.GetCurrentProcessToken())
	return err == nil && value.medium()
}

func desktopInstalledExecutable(p paths) (string, error) {
	active, err := readActiveRelease(p)
	if err != nil {
		return "", err
	}
	want := filepath.Join(p.Release, "releases", active.BuildID, "runtime", "maister-supervisor-native.exe")
	actual, err := os.Executable()
	if err != nil || !strings.EqualFold(actual, want) {
		return "", errors.New("desktop control needs the active installed executable")
	}
	for root := want; ; root = filepath.Dir(root) {
		name, err := windows.UTF16PtrFromString(root)
		if err != nil {
			return "", err
		}
		attrs, err := windows.GetFileAttributes(name)
		if err != nil || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return "", errors.New("desktop control rejected a redirected installation")
		}
		if strings.EqualFold(root, p.Release) {
			break
		}
	}
	return want, nil
}

type desktopShellExecute struct {
	size, mask                        uint32
	window                            windows.Handle
	verb, file, parameters, directory *uint16
	show                              int32
	instance                          windows.Handle
	idList                            uintptr
	class                             *uint16
	classKey                          windows.Handle
	hotKey                            uint32
	icon, process                     windows.Handle
}

func enterDesktopShell() (func(), error) {
	runtime.LockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED|windows.COINIT_DISABLE_OLE1DDE); err != nil && !errors.Is(err, windows.Errno(windows.S_FALSE)) {
		runtime.UnlockOSThread()
		return nil, err
	}
	return func() { windows.CoUninitialize(); runtime.UnlockOSThread() }, nil
}

func elevateDesktopController(executable string, args ...string) (windows.Handle, error) {
	release, err := enterDesktopShell()
	if err != nil {
		return 0, err
	}
	defer release()
	verb, _ := windows.UTF16PtrFromString("runas")
	filename, err := windows.UTF16PtrFromString(executable)
	if err != nil {
		return 0, err
	}
	parameters, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(args))
	if err != nil {
		return 0, err
	}
	const keepProcess = 0x40
	const noAsync = 0x100
	info := desktopShellExecute{mask: keepProcess | noAsync, verb: verb, file: filename, parameters: parameters}
	info.size = uint32(unsafe.Sizeof(info))
	result, _, callErr := shellExecuteEx.Call(uintptr(unsafe.Pointer(&info)))
	if result == 0 {
		if errors.Is(callErr, windows.ERROR_CANCELLED) {
			return 0, errors.New("Windows administrator authorization was cancelled. To verify manually, run start from an elevated Windows terminal.")
		}
		return 0, fmt.Errorf("start the Windows supervisor controller: %w", callErr)
	}
	if info.process == 0 {
		return 0, errors.New("Windows returned no supervisor controller process")
	}
	return info.process, nil
}

func desktopPipeReference(ref string) (string, error) {
	if len(ref) != 64 {
		return "", errors.New("invalid desktop pipe reference")
	}
	if _, err := hex.DecodeString(ref); err != nil {
		return "", errors.New("invalid desktop pipe reference")
	}
	return `\\.\pipe\MAIsterSupervisorDesktop-` + ref, nil
}

func verifyDesktopImage(process windows.Handle, exe string) error {
	name := make([]uint16, 32768)
	length := uint32(len(name))
	if err := windows.QueryFullProcessImageName(process, 0, &name[0], &length); err != nil || !strings.EqualFold(windows.UTF16ToString(name[:length]), exe) {
		return errors.New("desktop process executable does not match the installed controller")
	}
	return nil
}

func readDesktopProcessToken(process windows.Handle) (windows.Token, desktopPrincipal, error) {
	var token windows.Token
	if err := windows.OpenProcessToken(process, windows.TOKEN_QUERY, &token); err != nil {
		return 0, desktopPrincipal{}, err
	}
	identity, err := tokenDesktopPrincipal(token)
	if err != nil {
		token.Close()
		return 0, desktopPrincipal{}, err
	}
	return token, identity, nil
}

func desktopPipePeer(conn net.Conn, server bool) (uint32, error) {
	pipe, ok := conn.(pipeHandle)
	if !ok {
		return 0, errors.New("desktop pipe has no process identity")
	}
	var pid uint32
	read := windows.GetNamedPipeClientProcessId
	if server {
		read = windows.GetNamedPipeServerProcessId
	}
	if err := read(windows.Handle(pipe.Fd()), &pid); err != nil {
		return 0, err
	}
	return pid, nil
}

func verifyLaunchedDesktopController(conn net.Conn, process windows.Handle, executable string, expectedSession uint32) error {
	pid, err := windows.GetProcessId(process)
	peer, peerErr := desktopPipePeer(conn, false)
	if err != nil || peerErr != nil || pid == 0 || peer != pid {
		return errors.New("unexpected Windows supervisor controller process")
	}
	var session uint32
	if err := windows.ProcessIdToSessionId(pid, &session); err != nil || session == 0 || session != expectedSession {
		return errors.New("Windows supervisor controller belongs to another desktop")
	}
	return verifyDesktopImage(process, executable)
}

func runDesktopBroker(p paths, origin string) error {
	principal, err := tokenDesktopPrincipal(windows.GetCurrentProcessToken())
	if err != nil || !principal.medium() || desktopStartOrigin([]string{"start", "--web", origin}) == "" {
		return errors.New("browser elevation requires the original Windows desktop session")
	}
	// The desktop Node process owns Ctrl-C and sends the bounded interrupt frame.
	interrupts := make(chan os.Signal, 1)
	signal.Notify(interrupts, os.Interrupt)
	defer signal.Stop(interrupts)
	executable, err := desktopInstalledExecutable(p)
	if err != nil {
		return err
	}
	var random [32]byte
	if _, err := rand.Read(random[:]); err != nil {
		return err
	}
	ref := hex.EncodeToString(random[:])
	pipe, err := desktopPipeReference(ref)
	if err != nil {
		return err
	}
	acl := "O:" + principal.user.String() + "D:P(D;;GA;;;NU)(A;;GA;;;BA)(A;;GA;;;" + principal.logon.String() + ")"
	listener, err := winio.ListenPipe(pipe, &winio.PipeConfig{SecurityDescriptor: acl, InputBufferSize: 4096, OutputBufferSize: 2048})
	if err != nil {
		return errors.New("could not reserve the private Windows desktop channel")
	}
	defer listener.Close()
	process, err := elevateDesktopController(executable, "desktop-controller", ref, strconv.Itoa(os.Getpid()), origin)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	stopListen := context.AfterFunc(ctx, func() { listener.Close() })
	conn, err := listener.Accept()
	stopListen()
	listener.Close()
	if err != nil {
		return errors.New("Windows supervisor controller did not open the desktop channel. To verify manually, run start from an elevated Windows terminal.")
	}
	defer conn.Close()
	// The medium-integrity broker has the exact runas process handle and the
	// private pipe peer PID. The elevated endpoint verifies the split UAC token.
	if err := verifyLaunchedDesktopController(conn, process, executable, principal.session); err != nil {
		return fmt.Errorf("%w. To verify manually, run start from an elevated Windows terminal", err)
	}
	if err := conn.SetDeadline(time.Now().Add(desktopMaximum)); err != nil {
		return err
	}
	// The controller starts Node only after both endpoints validate one another.
	if _, err := conn.Write([]byte{1}); err != nil {
		return err
	}
	finished := make(chan error, 1)
	go func() {
		finished <- forwardDesktopFrames(conn, os.Stdin, 2048, toController)
		conn.Close()
	}()
	err = forwardDesktopFrames(os.Stdout, conn, 4096, fromController)
	select {
	case failure := <-finished:
		if failure != nil {
			return failure
		}
	default:
	}
	if err != nil {
		return err
	}
	status, err := windows.WaitForSingleObject(process, 30_000)
	if err != nil || status != windows.WAIT_OBJECT_0 {
		return errors.New("Windows supervisor controller did not finish")
	}
	var code uint32
	if err := windows.GetExitCodeProcess(process, &code); err != nil || code != 0 {
		return errors.New("Windows supervisor start failed")
	}
	return nil
}

func runDesktopController(p paths, ref, parent, origin string) error {
	live := windows.GetCurrentProcessToken()
	elevated, err := tokenDesktopPrincipal(live)
	parentPID, idErr := strconv.ParseUint(parent, 10, 32)
	if err != nil || idErr != nil || parentPID == 0 || !elevated.elevated || !elevated.localConsole() ||
		desktopStartOrigin([]string{"start", "--web", origin}) == "" {
		return errors.New("invalid native desktop elevation")
	}
	executable, err := desktopInstalledExecutable(p)
	if err != nil {
		return err
	}
	pipe, err := desktopPipeReference(ref)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), desktopMaximum)
	defer cancel()
	dial, stopDial := context.WithTimeout(ctx, 15*time.Second)
	defer stopDial()
	conn, err := winio.DialPipeAccess(dial, pipe, windows.GENERIC_READ|windows.GENERIC_WRITE|windows.READ_CONTROL)
	if err != nil {
		return errors.New("could not reach the private Windows desktop channel")
	}
	defer conn.Close()
	peer, err := desktopPipePeer(conn, true)
	if err != nil || peer != uint32(parentPID) {
		return errors.New("unexpected Windows desktop parent process")
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, peer)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	if err := verifyDesktopImage(process, executable); err != nil {
		return err
	}
	token, medium, err := readDesktopProcessToken(process)
	if err != nil {
		return err
	}
	defer token.Close()
	if !desktopTokensMatch(live, elevated, medium) || requirePipeOwner(conn, medium.user) != nil {
		return errors.New("Windows desktop parent is outside the original interactive session")
	}
	if err := conn.SetDeadline(time.Now().Add(20 * time.Second)); err != nil {
		return err
	}
	var ready [1]byte
	if n, err := conn.Read(ready[:]); err != nil || n != 1 || ready[0] != 1 {
		return errors.New("Windows desktop parent did not verify the controller")
	}
	if err := conn.SetDeadline(time.Now().Add(desktopMaximum)); err != nil {
		return err
	}
	return runDesktopNode(ctx, conn, p, executable, origin)
}

func runDesktopNode(ctx context.Context, conn net.Conn, p paths, executable, origin string) error {
	release := filepath.Dir(filepath.Dir(executable))
	systemRoot, err := windows.GetSystemWindowsDirectory()
	if err != nil {
		return err
	}
	systemDirectory, err := windows.GetSystemDirectory()
	if err != nil {
		return err
	}
	command := exec.CommandContext(ctx, filepath.Join(release, "runtime", "node.exe"),
		filepath.Join(release, "deploy", "maister-supervisor.mjs"), "start", "--web", origin, "--desktop-control")
	command.Dir = release
	command.Env = []string{
		"SYSTEMROOT=" + systemRoot, "WINDIR=" + systemRoot, "PATH=" + systemDirectory,
		"PROGRAMDATA=" + filepath.Dir(p.ConnectorState), "PROGRAMFILES=" + filepath.Dir(p.Release),
	}
	inputReader, inputWriter, err := os.Pipe()
	if err != nil {
		return err
	}
	defer inputReader.Close()
	defer inputWriter.Close()
	outputReader, outputWriter, err := os.Pipe()
	if err != nil {
		return err
	}
	defer outputReader.Close()
	defer outputWriter.Close()
	command.Stdin, command.Stdout = inputReader, outputWriter
	if err := command.Start(); err != nil {
		return err
	}
	inputReader.Close()
	outputWriter.Close()
	go func() {
		forwardDesktopFrames(inputWriter, conn, 2048, toController)
		inputWriter.Close()
	}()
	relayErr := forwardDesktopFrames(conn, outputReader, 4096, fromController)
	if relayErr != nil {
		command.Process.Kill()
	}
	waitErr := command.Wait()
	return errors.Join(relayErr, waitErr)
}

func openDesktopBrowser(entry string) error {
	if !mediumDesktopAvailable() || !desktopLoopbackURL(entry) {
		return errors.New("the desktop browser opener refused this request")
	}
	release, err := enterDesktopShell()
	if err != nil {
		return err
	}
	defer release()
	verb, _ := windows.UTF16PtrFromString("open")
	target, err := windows.UTF16PtrFromString(entry)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, verb, target, nil, nil, windows.SW_SHOWNORMAL)
}

func desktopPeerPID(clientPort, serverPort uint16) uint32 {
	var size uint32
	const tcpTableConnections = 4
	const maxTable = 4 * 1024 * 1024
	for range 3 {
		if size > maxTable {
			return 0
		}
		data := make([]byte, max(size, 1))
		result, _, _ := getTCPTable.Call(uintptr(unsafe.Pointer(&data[0])), uintptr(unsafe.Pointer(&size)), 0,
			windows.AF_INET, tcpTableConnections, 0)
		if result == 0 {
			return desktopSocketOwner(data, clientPort, serverPort)
		}
		if result != uintptr(windows.ERROR_INSUFFICIENT_BUFFER) {
			return 0
		}
	}
	return 0
}

func verifyDesktopSocket(client, listener string) error {
	self, err := tokenDesktopPrincipal(windows.GetCurrentProcessToken())
	if err != nil || !self.medium() {
		return errors.New("browser peer check requires the original desktop")
	}
	clientPort, err := desktopPort(client)
	if err != nil {
		return err
	}
	listenerPort, err := desktopPort(listener)
	if err != nil || listenerPort == clientPort {
		return errors.New("invalid browser socket tuple")
	}
	pid := desktopPeerPID(clientPort, listenerPort)
	if pid == 0 {
		return errors.New("no unique browser socket peer")
	}
	process, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	token, peer, err := readDesktopProcessToken(process)
	if err != nil {
		return err
	}
	defer token.Close()
	status, err := windows.WaitForSingleObject(process, 0)
	if err != nil || status != uint32(windows.WAIT_TIMEOUT) || !peer.sameDesktop(self) ||
		peer.elevated || peer.integrity >= highIntegrity || desktopPeerPID(clientPort, listenerPort) != pid {
		return errors.New("browser socket peer is outside the original desktop")
	}
	return nil
}

func writeDesktopEligibility(p paths) error {
	_, err := desktopInstalledExecutable(p)
	return json.NewEncoder(os.Stdout).Encode(err == nil && mediumDesktopAvailable())
}
