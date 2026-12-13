//go:build windows

package main

import (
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
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

type serviceHandler struct {
	name    string
	release string
	node    string
	paths   paths
}

func (s serviceHandler) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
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
	go func() { done <- s.serve(ctx, ready) }()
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

func (s serviceHandler) serve(ctx context.Context, ready chan<- struct{}) error {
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
		return s.runWorkload(ctx, sid, ready)
	}
	return s.runConnectorBroker(ctx, sid, ready)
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
	manager, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return err
	}
	defer windows.CloseServiceHandle(manager)
	name, err := windows.UTF16PtrFromString(serviceName)
	if err != nil {
		return err
	}
	service, err := windows.OpenService(manager, name, windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return err
	}
	defer windows.CloseServiceHandle(service)
	var status windows.SERVICE_STATUS_PROCESS
	var bytesNeeded uint32
	if err := windows.QueryServiceStatusEx(service, windows.SC_STATUS_PROCESS_INFO, (*byte)(unsafe.Pointer(&status)),
		uint32(unsafe.Sizeof(status)), &bytesNeeded); err != nil {
		return err
	}
	if peer == 0 || peer != status.ProcessId || status.CurrentState != windows.SERVICE_RUNNING {
		return errors.New("pipe peer is outside the corresponding SCM service")
	}
	return nil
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

// Return only known public diagnostics. Child stderr can contain private data.
func connectorRefusal(err error) string {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		for _, reason := range []string{"invitation_expired", "invitation_cancelled", "instance_mismatch", "invitation_invalid", "enrollment_identity_conflict", "TLS certificate validation failed", "Expected a versioned MAIster invitation", "different origin or workload store", "temporarily unavailable"} {
			if strings.Contains(string(exit.Stderr), reason) {
				return "Connector refused: " + reason
			}
		}
	}
	return "The connector refused the operation. Check service status and the protected service log."
}

func (b *connectorBroker) control(ctx context.Context, client net.Conn) {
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
		if err := os.Remove(filepath.Join(b.paths.ConnectorState, "start-connector")); err != nil && !errors.Is(err, os.ErrNotExist) {
			answer.Encode(response{Reason: "Could not disable automatic connector restart"})
			return
		}
		answer.Encode(response{Result: json.RawMessage("true")})
		return
	case "enroll":
		args = append(args, "--instance", req.Origin, "--invitation-stdin", "--slots", "1")
	case "prepare-start":
		args = append(args, req.Origin)
	default:
		if !slices.Contains([]string{"status", "stop-evidence", "pause-for-stop", "finish-stop", "pause", "resume", "rotate", "unpair"}, req.Action) {
			answer.Encode(response{Reason: "Invalid native connector command"})
			return
		}
	}
	dir := b.paths.ConnectorState
	command := childCommand(b.node, b.release, dir, "--connector-cli", args...)
	serviceEnv(dir, b.release, relayPipe, command)
	command.Env = append(command.Env, "MAISTER_CONNECTOR_STATE_DIRECTORY="+dir)
	if req.Action == "enroll" {
		command.Stdin = strings.NewReader(req.Invitation + "\n")
	}
	output, err := command.Output()
	if err != nil || len(output) > 4096 || !json.Valid(output) {
		log.Printf("local connector operation %s failed: %v", req.Action, err)
		answer.Encode(response{Reason: connectorRefusal(err)})
		return
	}
	answer.Encode(response{Result: json.RawMessage(output)})
}

func (s serviceHandler) runConnectorBroker(ctx context.Context, sid *windows.SID, ready chan<- struct{}) error {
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
	if _, err := os.Stat(filepath.Join(s.paths.ConnectorState, "start-connector")); err == nil {
		if err := broker.start(ctx); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return serveReadyPipe(ctx, controlPipe, allowOnly(sid, "BA"), ready, func(client net.Conn) {
		broker.control(ctx, client)
	})
}
