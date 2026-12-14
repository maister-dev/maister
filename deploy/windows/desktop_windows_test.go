//go:build windows

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net"
	"os"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func TestWindowsDesktopTCPTableReportsTheAcceptedSocketOwner(t *testing.T) {
	server, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	client, err := net.DialTCP("tcp4", nil, server.Addr().(*net.TCPAddr))
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	peer, err := server.AcceptTCP()
	if err != nil {
		t.Fatal(err)
	}
	defer peer.Close()
	owner := desktopPeerPID(uint16(peer.RemoteAddr().(*net.TCPAddr).Port), uint16(peer.LocalAddr().(*net.TCPAddr).Port))
	if owner != uint32(os.Getpid()) {
		t.Fatalf("established loopback client belongs to PID %d", owner)
	}
}

func TestWindowsDesktopPipeAttestsBothEndpoints(t *testing.T) {
	var random [32]byte
	if _, err := rand.Read(random[:]); err != nil {
		t.Fatal(err)
	}
	path, err := desktopPipeReference(hex.EncodeToString(random[:]))
	if err != nil {
		t.Fatal(err)
	}
	owner, err := currentSID()
	if err != nil {
		t.Fatal(err)
	}
	server, err := winio.ListenPipe(path, &winio.PipeConfig{SecurityDescriptor: allowOnly(owner)})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	type accepted struct {
		conn net.Conn
		err  error
	}
	result := make(chan accepted, 1)
	go func() { conn, err := server.Accept(); result <- accepted{conn, err} }()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	client, err := winio.DialPipeAccess(ctx, path, windows.GENERIC_READ|windows.GENERIC_WRITE|windows.READ_CONTROL)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	var incoming accepted
	select {
	case incoming = <-result:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if incoming.err != nil {
		t.Fatal(incoming.err)
	}
	defer incoming.conn.Close()
	actualClient, clientErr := desktopPipePeer(incoming.conn, false)
	actualServer, serverErr := desktopPipePeer(client, true)
	if clientErr != nil || serverErr != nil || actualClient != uint32(os.Getpid()) || actualServer != uint32(os.Getpid()) {
		t.Fatal("native named pipe did not attest both process endpoints")
	}
	if err := requirePipeOwner(client, owner); err != nil {
		t.Fatal(err)
	}
}
