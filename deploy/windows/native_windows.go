//go:build windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

const (
	workloadName  = "MAIsterWorkload"
	connectorName = "MAIsterConnector"
	workloadPipe  = `\\.\pipe\MAIsterSupervisorWorkload`
	controlPipe   = `\\.\pipe\MAIsterSupervisorControl`
	relayPipe     = `\\.\pipe\MAIsterSupervisorConnectorRelay`
)

type paths struct {
	Release        string
	ConnectorState string
	WorkloadState  string
}

func systemPaths() (paths, error) {
	program, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		return paths{}, err
	}
	data, err := windows.KnownFolderPath(windows.FOLDERID_ProgramData, 0)
	if err != nil {
		return paths{}, err
	}
	return paths{filepath.Join(program, "MAIster Supervisor"), filepath.Join(data, "MAIster Supervisor Connector"), filepath.Join(data, "MAIster Supervisor Workload")}, nil
}

func serviceSID(name string) (*windows.SID, error) {
	sid, _, _, err := windows.LookupSID("", "NT SERVICE\\"+name)
	return sid, err
}

func currentSID() (*windows.SID, error) {
	entry, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return entry.User.Sid, nil
}

func securityDescriptor(sddl string) (*windows.SECURITY_DESCRIPTOR, error) {
	return windows.SecurityDescriptorFromString(sddl)
}

func protectedDirectory(path, dacl string) error {
	sd, err := securityDescriptor(dacl)
	if err != nil {
		return err
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	attributes := windows.SecurityAttributes{Length: uint32(unsafe.Sizeof(windows.SecurityAttributes{})), SecurityDescriptor: sd}
	err = windows.CreateDirectory(name, &attributes)
	if err == nil {
		return nil
	}
	if !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return fmt.Errorf("create protected directory: %w", err)
	}
	return verifyDirectory(name, sd)
}

func verifyDirectory(name *uint16, expectedSD *windows.SECURITY_DESCRIPTOR) error {
	handle, err := windows.CreateFile(name, windows.READ_CONTROL, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(handle)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return errors.New("protected state must be a native directory")
	}
	existing, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	owner, _, err := existing.Owner()
	if err != nil {
		return err
	}
	if !owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) && !owner.IsWellKnown(windows.WinLocalSystemSid) {
		return errors.New("protected installation and state require an administrator-owned directory")
	}
	control, _, err := existing.Control()
	if err != nil {
		return err
	}
	_, actual, haveACL := strings.Cut(existing.String(), "D:")
	_, expected, expectACL := strings.Cut(expectedSD.String(), "D:")
	if control&windows.SE_DACL_PROTECTED == 0 || !haveACL || !expectACL || actual != expected {
		return errors.New("the existing protected directory has an unexpected access policy")
	}
	return nil
}

func installRoot(p paths) error {
	return protectedDirectory(p.Release, "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GRGX;;;BU)")
}

func provision(p paths, release, node string) error {
	if !filepath.IsAbs(release) || !filepath.IsAbs(node) {
		return errors.New("release and Node must be absolute paths")
	}
	parent := filepath.Join(p.Release, "releases")
	if !strings.EqualFold(filepath.Dir(release), parent) {
		return errors.New("the service release must be under the verified installation")
	}
	helper := filepath.Join(release, "runtime", "maister-supervisor-native.exe")
	services, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer services.Disconnect()
	for _, name := range []string{workloadName, connectorName} {
		config := mgr.Config{
			DisplayName: name, ServiceType: windows.SERVICE_WIN32_OWN_PROCESS, StartType: mgr.StartManual, ServiceStartName: "NT SERVICE\\" + name,
			SidType: windows.SERVICE_SID_TYPE_UNRESTRICTED, Description: "MAIster enrolled execution host",
		}
		if name == connectorName {
			config.Dependencies = []string{workloadName}
		}
		service, err := services.OpenService(name)
		if errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			service, err = services.CreateService(name, helper, config, "service", name, release, node)
		} else if err == nil {
			err = reconfigureStopped(service, helper, config, name, release, node)
		}
		if service != nil {
			service.Close()
		}
		if err != nil {
			return fmt.Errorf("provision %s: %w", name, err)
		}
		sid, err := serviceSID(name)
		if err != nil {
			return err
		}
		dir := p.WorkloadState
		if name == connectorName {
			dir = p.ConnectorState
		}
		if err := protectedDirectory(dir, "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;"+sid.String()+")"); err != nil {
			return err
		}
	}
	return nil
}

func reconfigureStopped(service *mgr.Service, helper string, config mgr.Config, name, release, node string) error {
	status, err := service.Query()
	if err != nil {
		return err
	}
	if status.State != svc.Stopped {
		return errors.New("stop the installed workload and connector before upgrading")
	}
	before, err := service.Config()
	if err != nil {
		return err
	}
	if before.ServiceType != config.ServiceType {
		return errors.New("existing service must own its process")
	}
	if !strings.EqualFold(before.ServiceStartName, config.ServiceStartName) {
		return errors.New("existing service has a different execution identity")
	}
	config.BinaryPathName = windows.ComposeCommandLine([]string{helper, "service", name, release, node})
	return service.UpdateConfig(config)
}

func serviceAction(name, operation string) error {
	if name != workloadName && name != connectorName {
		return errors.New("unknown installed service")
	}
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	service, err := m.OpenService(name)
	if err != nil {
		return err
	}
	defer service.Close()
	if operation == "status" {
		status, err := service.Query()
		if err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(status.State == svc.Running)
	}
	if operation == "enable" || operation == "disable" {
		config, err := service.Config()
		if err != nil {
			return err
		}
		config.StartType = mgr.StartManual
		if operation == "enable" {
			config.StartType = mgr.StartAutomatic
		}
		return service.UpdateConfig(config)
	}
	status, err := service.Query()
	if err != nil {
		return err
	}
	expected := svc.Running
	if operation == "start-drained" && status.State == svc.Stopped {
		err = service.Start("drain")
	} else if operation == "start" && status.State == svc.Stopped {
		err = service.Start()
	} else if operation == "stop" {
		expected = svc.Stopped
		if status.State == svc.Running {
			_, err = service.Control(svc.Stop)
		}
	}
	if err != nil {
		return err
	}
	timeout := time.Now().Add(30 * time.Second)
	for time.Now().Before(timeout) {
		status, err = service.Query()
		if err != nil {
			return err
		}
		if status.State == expected {
			return nil
		}
		time.Sleep(100 * time.Millisecond)
	}
	return fmt.Errorf("%s did not reach the requested service state", name)
}

type pipeHandle interface{ Fd() uintptr }

func requirePipeOwner(connection net.Conn, expected *windows.SID) error {
	pipe, ok := connection.(pipeHandle)
	if !ok {
		return errors.New("native named pipe has no security handle")
	}
	sd, err := windows.GetSecurityInfo(windows.Handle(pipe.Fd()), windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("read peer pipe owner: %w", err)
	}
	owner, _, err := sd.Owner()
	if err != nil || !owner.Equals(expected) {
		return errors.New("named-pipe server owner does not match the installed service account")
	}
	return nil
}

func allowOnly(service *windows.SID, peers ...string) string {
	dacl := "O:" + service.String() + "D:P(D;;GA;;;NU)(A;;GA;;;SY)(A;;GA;;;" + service.String() + ")"
	for _, peer := range peers {
		// Generic read/write permits standard Node pipe connections. The server
		// is exclusive and every outbound relay validates its native owner.
		dacl += "(A;;GRGWRC;;;" + peer + ")"
	}
	return dacl
}

func childDefaultDacl(sid *windows.SID) error {
	token := windows.Token(0)
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ADJUST_DEFAULT, &token); err != nil {
		return err
	}
	defer token.Close()
	sd, err := securityDescriptor(allowOnly(sid))
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	info := struct{ acl *windows.ACL }{dacl}
	err = windows.SetTokenInformation(token, windows.TokenDefaultDacl, (*byte)(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info)))
	runtime.KeepAlive(sd)
	return err
}

func serveReadyPipe(ctx context.Context, name, policy string, ready chan<- struct{}, handle func(net.Conn)) error {
	listener, err := winio.ListenPipe(name, &winio.PipeConfig{SecurityDescriptor: policy})
	if err != nil {
		return err
	}
	defer listener.Close()
	close(ready)
	stop := context.AfterFunc(ctx, func() { listener.Close() })
	defer stop()
	seats := make(chan struct{}, 32)
	for {
		client, err := listener.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		select {
		case seats <- struct{}{}:
			go func() {
				defer func() { <-seats }()
				defer client.Close()
				handle(client)
			}()
		default:
			client.Close()
		}
	}
}

func dialProtected(ctx context.Context, path string, owner *windows.SID) (net.Conn, error) {
	connection, err := winio.DialPipeAccess(ctx, path, windows.GENERIC_READ|windows.GENERIC_WRITE|windows.READ_CONTROL)
	if err != nil {
		return nil, err
	}
	if err := requirePipeOwner(connection, owner); err != nil {
		connection.Close()
		return nil, err
	}
	return connection, nil
}

func relayConnection(ctx context.Context, client net.Conn, target string, expected *windows.SID) {
	timeout, stop := context.WithTimeout(ctx, 4*time.Second)
	defer stop()
	upstream, err := dialProtected(timeout, target, expected)
	if err != nil {
		log.Print(err)
		return
	}
	defer upstream.Close()
	finished := make(chan struct{}, 2)
	copyHalf := func(destination, source net.Conn) {
		if _, err := io.Copy(destination, source); err != nil && !errors.Is(err, net.ErrClosed) {
			log.Printf("named-pipe stream ended: %v", err)
		}
		finished <- struct{}{}
	}
	go copyHalf(upstream, client)
	go copyHalf(client, upstream)
	select {
	case <-ctx.Done():
	case <-finished:
	}
}

type request struct {
	Action     string `json:"action"`
	Origin     string `json:"origin,omitempty"`
	Invitation string `json:"invitation,omitempty"`
}
type response struct {
	Result json.RawMessage `json:"result,omitempty"`
	Reason string          `json:"reason,omitempty"`
}

func roundTrip(ctx context.Context, input io.Reader) error {
	peer, err := serviceSID(connectorName)
	if err != nil {
		return err
	}
	message, err := io.ReadAll(io.LimitReader(input, 2049))
	if err != nil || len(message) > 2048 {
		return errors.New("invalid control request")
	}
	connection, err := dialProtected(ctx, controlPipe, peer)
	if err != nil {
		return err
	}
	defer connection.Close()
	if deadline, ok := ctx.Deadline(); ok {
		if err := connection.SetDeadline(deadline); err != nil {
			return err
		}
	}
	if _, err := connection.Write(append(message, '\n')); err != nil {
		return err
	}
	var reply response
	if err := json.NewDecoder(io.LimitReader(connection, 8192)).Decode(&reply); err != nil {
		return err
	}
	if reply.Reason != "" {
		return errors.New(reply.Reason)
	}
	return json.NewEncoder(os.Stdout).Encode(reply.Result)
}

func run(args []string) error {
	p, err := systemPaths()
	if err != nil {
		return err
	}
	switch {
	case slices.Equal(args, []string{"paths"}):
		return json.NewEncoder(os.Stdout).Encode(p)
	case slices.Equal(args, []string{"init"}):
		return installRoot(p)
	case len(args) == 3 && args[0] == "install":
		return provision(p, args[1], args[2])
	case len(args) == 4 && args[0] == "service":
		if args[1] != workloadName && args[1] != connectorName {
			return errors.New("unknown native service")
		}
		return svc.Run(args[1], serviceHandler{args[1], args[2], args[3], p})
	case slices.Equal(args, []string{"start-drained", connectorName}):
		return serviceAction(connectorName, "start-drained")
	case len(args) == 2 && slices.Contains([]string{"start", "stop", "status", "enable", "disable"}, args[0]):
		return serviceAction(args[1], args[0])
	case slices.Equal(args, []string{"control"}):
		ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
		defer cancel()
		return roundTrip(ctx, os.Stdin)
	case slices.Equal(args, []string{"boot-id"}):
		return printBootIdentity()
	case len(args) == 2 && args[0] == "activate":
		return activateRelease(p, args[1])
	case len(args) >= 2 && strings.HasPrefix(args[0], "job-"):
		return jobCommand(args)
	case len(args) == 3 && args[0] == "replace":
		return replaceState(p.ConnectorState, args[1], args[2])
	case len(args) == 2 && args[0] == "verify-state":
		return verifyConnectorState(p, args[1])
	case len(args) == 3 && args[0] == "read-state":
		if err := verifyConnectorState(p, args[1]); err != nil {
			return err
		}
		return readStateRecord(p.ConnectorState, args[2])
	default:
		return errors.New("invalid native supervisor launcher action")
	}
}

func main() {
	path, err := os.Executable()
	if err == nil && strings.EqualFold(filepath.Base(path), "maister-supervisor.exe") {
		var stderrErr error
		code, stderrErr := runOperator(os.Args[1:])
		if stderrErr != nil {
			fmt.Fprintln(os.Stderr, "MAIster Windows launcher:", stderrErr)
		}
		os.Exit(code)
	}
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "MAIster Windows service:", err)
		os.Exit(1)
	}
}

func childCommand(node, release, state, mode string, arguments ...string) *exec.Cmd {
	flags := []string{"--use-system-ca", "--use-env-proxy", filepath.Join(release, "supervisor", "dist", "main.js"), mode}
	command := exec.Command(node, append(flags, arguments...)...)
	command.Dir = state
	command.Env = append(os.Environ(), "NODE_ENV=production", "HOME="+state, "USERPROFILE="+state)
	return command
}

func replaceState(base, source, destination string) error {
	if !strings.EqualFold(filepath.Dir(source), base) || !strings.EqualFold(filepath.Dir(destination), base) ||
		!strings.HasPrefix(filepath.Base(source), ".state-") ||
		!slices.Contains([]string{"state.json", "transport.json", "slots.json", "lease-status.json"}, filepath.Base(destination)) {
		return errors.New("state replacement is outside the protected connector directory")
	}
	from, err := windows.UTF16PtrFromString(source)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(destination)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}

func verifyConnectorState(p paths, value string) error {
	if !strings.EqualFold(value, p.ConnectorState) {
		return errors.New("connector state path does not match the native installation")
	}
	sid, err := currentSID()
	if err != nil {
		return err
	}
	expected, err := serviceSID(connectorName)
	if err != nil || !sid.Equals(expected) {
		return errors.New("protected connector state requires the connector service identity")
	}
	security, err := securityDescriptor("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + sid.String() + ")")
	if err != nil {
		return err
	}
	name, err := windows.UTF16PtrFromString(value)
	if err != nil {
		return err
	}
	return verifyDirectory(name, security)
}

func getPID(text string) (uint32, error) {
	value, err := strconv.ParseUint(text, 10, 32)
	return uint32(value), err
}

func readStateRecord(directory, name string) error {
	if !slices.Contains([]string{"state.json", "transport.json", "slots.json", "lease-status.json"}, name) {
		return errors.New("unknown protected connector record")
	}
	entry, err := windows.UTF16PtrFromString(filepath.Join(directory, name))
	if err != nil {
		return err
	}
	handle, err := windows.CreateFile(entry, windows.GENERIC_READ, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
		return nil
	}
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(handle), name)
	defer file.Close()
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	limit := uint32(4096)
	if name == "slots.json" {
		limit = 131072
	}
	if info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 ||
		info.NumberOfLinks != 1 || info.FileSizeHigh != 0 || info.FileSizeLow == 0 || info.FileSizeLow > limit {
		return errors.New("protected connector record is not a bounded private file")
	}
	_, err = io.Copy(os.Stdout, io.LimitReader(file, int64(limit)+1))
	return err
}
