//go:build windows

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

type serviceHandler struct {
	name    string
	release string
	node    string
	paths   paths
}

func (s serviceHandler) Execute(args []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending, CheckPoint: 1, WaitHint: 8000}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dir := s.paths.WorkloadState
	if s.name == connectorName {
		dir = s.paths.ConnectorState
	}
	file, err := os.OpenFile(filepath.Join(dir, "service.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return true, 1
	}
	defer file.Close()
	log.SetOutput(file)
	done := make(chan error, 1)
	ready := make(chan struct{})
	go func() { done <- s.serve(ctx, ready, args) }()
	select {
	case err := <-done:
		log.Printf("startup failed: %v", err)
		return true, 1
	case <-ready:
	case <-time.After(8 * time.Second):
		log.Print("service startup timed out")
		return true, 1
	}
	running := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	changes <- running
	for {
		select {
		case err := <-done:
			if err != nil {
				log.Printf("service failed: %v", err)
				return true, 1
			}
			return false, 0
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				changes <- running
			case svc.Stop, svc.Shutdown:
				changes <- svc.Status{State: svc.StopPending, CheckPoint: 1, WaitHint: 30000}
				cancel()
				select {
				case err := <-done:
					if err != nil {
						log.Printf("shutdown failed: %v", err)
						return true, 1
					}
					return false, 0
				case <-time.After(28 * time.Second):
					log.Print("service shutdown exceeded its deadline")
					return true, 1
				}
			}
		}
	}
}

func (s serviceHandler) serve(ctx context.Context, ready chan<- struct{}, args []string) error {
	sid, err := currentSID()
	if err != nil {
		return err
	}
	expected, err := serviceSID(s.name)
	if err != nil || !expected.Equals(sid) {
		return errors.New("SCM service is running under an incorrect identity")
	}
	if err := childDefaultDacl(sid); err != nil {
		return fmt.Errorf("protect the inherited service token: %w", err)
	}
	if s.name == workloadName {
		if err := requirePrivatePeer(s.paths.ConnectorState); err != nil {
			return err
		}
		return s.runWorkload(ctx, sid, ready)
	}
	if err := requirePrivatePeer(s.paths.WorkloadState); err != nil {
		return err
	}
	return s.runConnectorBroker(ctx, sid, ready, args)
}

// Test denial under the real service token before starting children.
func requirePrivatePeer(directory string) error {
	name, err := windows.UTF16PtrFromString(directory)
	if err != nil {
		return err
	}
	handle, err := windows.CreateFile(name, windows.FILE_LIST_DIRECTORY,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT|windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("verify peer directory isolation: %w", err)
	}
	windows.CloseHandle(handle)
	return errors.New("service can read the other service's private directory")
}

func token() (string, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(random[:]), nil
}

func serviceClient(connection net.Conn, serviceName string) error {
	pipe, ok := connection.(pipeHandle)
	if !ok {
		return errors.New("invalid private pipe handle")
	}
	var peer uint32
	if err := windows.GetNamedPipeClientProcessId(windows.Handle(pipe.Fd()), &peer); err != nil {
		return err
	}
	status, err := serviceStatus(serviceName)
	if err != nil {
		return err
	}
	if peer == 0 || peer != status.ProcessId || status.State != svc.Running {
		return errors.New("pipe peer is outside the corresponding SCM service")
	}
	return nil
}

func serviceStatus(serviceName string) (svc.Status, error) {
	manager, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return svc.Status{}, err
	}
	defer windows.CloseServiceHandle(manager)
	name, err := windows.UTF16PtrFromString(serviceName)
	if err != nil {
		return svc.Status{}, err
	}
	handle, err := windows.OpenService(manager, name, windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return svc.Status{}, err
	}
	service := mgr.Service{Name: serviceName, Handle: handle}
	defer service.Close()
	return service.Query()
}

func waitForConnector(ctx context.Context) error {
	for {
		status, err := serviceStatus(connectorName)
		if err != nil {
			return err
		}
		if status.State == svc.Running && status.ProcessId == uint32(os.Getpid()) {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(30 * time.Millisecond):
		}
	}
}

func serviceEnv(dir, release, pipe string, command *exec.Cmd) {
	command.Env = append(command.Env,
		"MAISTER_RUNTIME_ROOT="+dir,
		"MAISTER_WINDOWS_NATIVE="+filepath.Join(release, "runtime", "maister-supervisor-native.exe"),
		"MAISTER_WORKLOAD_SOCKET="+pipe)
}

func (s serviceHandler) runWorkload(ctx context.Context, sid *windows.SID, ready chan<- struct{}) error {
	peer, err := serviceSID(connectorName)
	if err != nil {
		return err
	}
	id, err := token()
	if err != nil {
		return err
	}
	back := `\\.\pipe\MAIsterBackend-` + id
	dir := s.paths.WorkloadState
	child := childCommand(s.node, s.release, dir, "--service-gate", "--workload-pipe")
	serviceEnv(dir, s.release, back, child)
	child.Env = append(child.Env, "MAISTER_WORKLOAD_CREDENTIAL_ROOT="+dir)
	owner, err := startOwned(child)
	if err != nil {
		return err
	}
	defer owner.terminate()
	childDone := owner.done
	probe, stop := context.WithTimeout(ctx, 6*time.Second)
	err = waitForBackend(probe, childDone, func(deadline context.Context) error {
		dial, err := dialProtected(deadline, back, sid)
		if err != nil {
			return err
		}
		return dial.Close()
	})
	stop()
	if err != nil {
		return err
	}
	front := make(chan error, 1)
	go func() {
		front <- serveReadyPipe(ctx, workloadPipe, allowOnly(sid, peer.String()), ready, func(client net.Conn) {
			if err := serviceClient(client, connectorName); err != nil {
				log.Print(err)
				return
			}
			relayConnection(ctx, client, back, sid)
		})
	}()
	select {
	case <-ctx.Done():
		if err := owner.stop(); err != nil {
			return err
		}
		return <-front
	case err := <-childDone:
		return fmt.Errorf("workload process exited: %v", err)
	case err := <-front:
		return err
	}
}

type connectorBroker struct {
	serviceHandler
	mu       sync.Mutex
	outbound *ownedProcess
}

func (b *connectorBroker) start(ctx context.Context) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.outbound != nil {
		select {
		case <-b.outbound.done:
			b.outbound.terminate()
			b.outbound = nil
		default:
			return nil
		}
	}
	dir := b.paths.ConnectorState
	node := childCommand(b.node, b.release, dir, "--service-gate", "--connector")
	serviceEnv(dir, b.release, relayPipe, node)
	node.Env = append(node.Env, "MAISTER_CONNECTOR_STATE_DIRECTORY="+dir)
	child, err := startOwned(node)
	if err != nil {
		return err
	}
	b.outbound = child
	return nil
}

func (b *connectorBroker) stop() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.outbound == nil {
		return nil
	}
	return b.outbound.stop()
}

func (b *connectorBroker) command(args ...string) *exec.Cmd {
	dir := b.paths.ConnectorState
	command := childCommand(b.node, b.release, dir, "--connector-cli", args...)
	serviceEnv(dir, b.release, relayPipe, command)
	command.Env = append(command.Env, "MAISTER_CONNECTOR_STATE_DIRECTORY="+dir)
	return command
}

const connectorControlLimit = 4096

type connectorControlOutput struct{ data []byte }

func (output *connectorControlOutput) Write(data []byte) (int, error) {
	if len(data) > connectorControlLimit-len(output.data) {
		return 0, errors.New("connector control response exceeded its byte limit")
	}
	output.data = append(output.data, data...)
	return len(data), nil
}

// Capture only the last bounded diagnostic, where the native CLI reports its
// refusal. The broker maps this buffer to a public allowlist before sending it.
type connectorControlDiagnostic struct{ data []byte }

func (diagnostic *connectorControlDiagnostic) Write(data []byte) (int, error) {
	size := len(data)
	if size >= connectorControlLimit {
		diagnostic.data = append(diagnostic.data[:0], data[size-connectorControlLimit:]...)
	} else {
		retained := min(connectorControlLimit-size, len(diagnostic.data))
		copy(diagnostic.data, diagnostic.data[len(diagnostic.data)-retained:])
		diagnostic.data = append(diagnostic.data[:retained], data...)
	}
	return size, nil
}

// CLI commands use stdin for enrollment and keep stderr private. They need a
// separate kill-on-close job from the long-running connector.
func runControl(ctx context.Context, command *exec.Cmd) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	job, err := createKillJob(nil)
	if err != nil {
		return nil, err
	}
	var output connectorControlOutput
	var diagnostic connectorControlDiagnostic
	command.Stdout, command.Stderr = &output, &diagnostic
	if err := command.Start(); err != nil {
		windows.CloseHandle(job)
		return nil, err
	}
	if err := assignProcess(job, uint32(command.Process.Pid)); err != nil {
		windows.CloseHandle(job)
		command.Process.Kill()
		command.Wait()
		return nil, err
	}
	var once sync.Once
	closeJob := func() { once.Do(func() { windows.CloseHandle(job) }) }
	cancel := context.AfterFunc(ctx, closeJob)
	defer cancel()
	defer closeJob()
	if err := command.Wait(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			exit.Stderr = diagnostic.data
		}
		return nil, err
	}
	return output.data, nil
}

func (b *connectorBroker) clearMarker() error {
	err := os.Remove(filepath.Join(b.paths.ConnectorState, "start-connector"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// Return only known public diagnostics. Child stderr can contain private data.
func (b *connectorBroker) control(ctx context.Context, client net.Conn) {
	ctx, cancel := context.WithTimeout(ctx, 22*time.Second)
	defer cancel()
	if err := client.SetDeadline(time.Now().Add(23 * time.Second)); err != nil {
		return
	}
	answer := json.NewEncoder(client)
	var req request
	decoder := json.NewDecoder(io.LimitReader(client, 2048))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		answer.Encode(response{Reason: "Invalid supervisor control request"})
		return
	}
	args := []string{req.Action}
	var input io.Reader
	switch req.Action {
	case "start-connector":
		if err := os.WriteFile(filepath.Join(b.paths.ConnectorState, "start-connector"), []byte("enabled\n"), 0600); err != nil {
			answer.Encode(response{Reason: "Could not record connector startup"})
			return
		}
		if err := b.start(ctx); err != nil {
			log.Printf("start connector: %v", err)
			answer.Encode(response{Reason: "Could not start the enrolled connector"})
			return
		}
		answer.Encode(response{Result: json.RawMessage("true")})
		return
	case "stop-connector":
		if err := b.stop(); err != nil {
			answer.Encode(response{Reason: "The enrolled connector did not stop"})
			return
		}
		if err := b.clearMarker(); err != nil {
			answer.Encode(response{Reason: "Could not disable automatic connector restart"})
			return
		}
		answer.Encode(response{Result: json.RawMessage("true")})
		return
	case "enroll":
		args = append(args, "--instance", req.Origin, "--invitation-stdin", "--slots", "1")
		input = strings.NewReader(req.Invitation + "\n")
	case "prepare-start":
		args = append(args, req.Origin)
	case "browser-begin":
		args = append(args, req.Origin, req.Revision)
		if len(req.Presentation) != 0 {
			args = append(args, "desktop")
			input = bytes.NewReader(req.Presentation)
		}
	case "browser-bind":
		args = append(args, req.Origin, req.Revision)
		candidate, err := json.Marshal(req.Candidate)
		if err != nil {
			answer.Encode(response{Reason: "Invalid browser binding"})
			return
		}
		input = bytes.NewReader(candidate)
	case "browser-step", "browser-cancel":
		args = append(args, req.Origin, req.Revision)
	default:
		if !slices.Contains([]string{"status", "stop-evidence", "pause-for-stop", "finish-stop", "pause", "resume", "rotate", "unpair"}, req.Action) {
			answer.Encode(response{Reason: "Invalid native connector command"})
			return
		}
	}
	command := b.command(args...)
	command.Stdin = input
	output, err := runControl(ctx, command)
	if err != nil || !json.Valid(output) {
		log.Printf("local connector operation %s failed: %v", req.Action, err)
		answer.Encode(response{Reason: connectorRefusal(err)})
		return
	}
	if req.Action == "unpair" {
		if err := b.clearMarker(); err != nil {
			answer.Encode(response{Reason: "Could not clear connector startup after unpair"})
			return
		}
	}
	answer.Encode(response{Result: json.RawMessage(output)})
}

func (s serviceHandler) runConnectorBroker(ctx context.Context, sid *windows.SID, ready chan<- struct{}, args []string) error {
	peer, err := serviceSID(workloadName)
	if err != nil {
		return err
	}
	relay := make(chan error, 1)
	relayReady := make(chan struct{})
	go func() {
		relay <- serveReadyPipe(ctx, relayPipe, allowOnly(sid), relayReady, func(client net.Conn) {
			relayConnection(ctx, client, workloadPipe, peer)
		})
	}()
	select {
	case err := <-relay:
		return err
	case <-relayReady:
	case <-ctx.Done():
		return nil
	}
	broker := &connectorBroker{serviceHandler: s}
	defer broker.stop()
	drain := len(args) == 2 && args[1] == "drain"
	if drain {
		if _, err := runControl(ctx, broker.command("pause-for-stop")); err != nil {
			return fmt.Errorf("pause admission before broker recovery: %w", err)
		}
	}
	// The workload verifies our running SCM PID. Bind the control pipe first,
	// then wait for SCM to acknowledge Running before using the relay.
	started := make(chan struct{})
	control := make(chan error, 1)
	go func() {
		control <- serveReadyPipe(ctx, controlPipe, allowOnly(sid, "BA"), ready, func(client net.Conn) {
			select {
			case <-ctx.Done():
				return
			case <-started:
				broker.control(ctx, client)
			}
		})
	}()
	probe, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	if err := waitForConnector(probe); err != nil {
		return err
	}
	if !drain {
		if _, err := os.Stat(filepath.Join(s.paths.ConnectorState, "start-connector")); err == nil {
			if err := broker.start(ctx); err != nil {
				return err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	close(started)
	select {
	case err := <-control:
		return err
	case err := <-relay:
		return err
	}
}
