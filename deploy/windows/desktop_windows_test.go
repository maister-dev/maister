//go:build windows

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net"
	"net/http"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

func TestWindowsBrowserOpenerIsLimitedToInteractiveDesktop(t *testing.T) {
	var session uint32
	if err := windows.ProcessIdToSessionId(uint32(os.Getpid()), &session); err != nil {
		t.Fatal(err)
	}
	if session == 0 {
		if openDesktopBrowser("http://127.0.0.1:65432/start") == nil || verifyDesktopSocket("65431", "65432") == nil {
			t.Fatal("Session 0 accepted a desktop browser operation")
		}
		return
	}
	if os.Getenv("MAISTER_TEST_WINDOWS_DESKTOP") != "1" {
		t.Skip("opt in from a disposable interactive session to open its default browser")
	}
	principal, err := tokenDesktopPrincipal(windows.GetCurrentProcessToken())
	if err != nil || !principal.localConsole() {
		t.Fatalf("the browser fixture requires the original Windows desktop: %v", err)
	}
	if principal.elevated {
		if principal.integrity < highIntegrity || principal.integrity >= systemIntegrity ||
			openDesktopBrowser("http://127.0.0.1:65432/start") == nil || verifyDesktopSocket("65431", "65432") == nil {
			t.Fatal("the elevated desktop accepted a browser operation")
		}
		t.Log("the elevated console token was refused by the opener and peer verifier")
		return
	}
	if !principal.medium() {
		t.Fatal("the browser fixture requires a medium-integrity token")
	}
	listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	answer := make(chan error, 1)
	var once sync.Once
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	server := &http.Server{
		ReadHeaderTimeout: 2 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet || r.URL.RequestURI() != "/start" || r.Host != listener.Addr().String() ||
				r.Header.Get("Sec-Fetch-Mode") != "navigate" || r.Header.Get("Sec-Fetch-Dest") != "document" ||
				r.Header.Get("Sec-Fetch-Site") != "none" {
				http.NotFound(w, r)
				return
			}
			_, peerPort, err := net.SplitHostPort(r.RemoteAddr)
			if err == nil {
				err = verifyDesktopSocket(peerPort, port)
			}
			if err != nil {
				w.WriteHeader(http.StatusForbidden)
			} else {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
				_, err = w.Write([]byte("<!doctype html><title>MAIster desktop check</title><p>Local browser check complete. You can close this tab.</p><script>window.close()</script>"))
				if err == nil {
					err = http.NewResponseController(w).Flush()
				}
			}
			once.Do(func() { answer <- err })
		}),
	}
	t.Cleanup(func() {
		if err := server.Close(); err != nil {
			t.Error(err)
		}
	})
	go func() {
		if err := server.Serve(listener); err != http.ErrServerClosed {
			once.Do(func() { answer <- err })
		}
	}()
	started := time.Now()
	if err := openDesktopBrowser("http://" + listener.Addr().String() + "/start"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-answer:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("default Windows browser did not reach the verified local listener")
	}
	t.Logf("Windows default browser reached the medium-integrity desktop in %d ms", time.Since(started).Milliseconds())
}

func TestWindowsDesktopMatchesTheLinkedUACToken(t *testing.T) {
	if os.Getenv("MAISTER_TEST_WINDOWS_DESKTOP") != "1" {
		t.Skip("opt in from a disposable interactive Windows administrator account")
	}
	current := windows.GetCurrentProcessToken()
	medium, err := tokenDesktopPrincipal(current)
	if err != nil || !medium.medium() {
		t.Fatalf("expected the original medium-integrity desktop: %v", err)
	}
	linked, err := current.GetLinkedToken()
	if err != nil {
		t.Skipf("this interactive account has no accessible linked administrator token: %v", err)
	}
	defer linked.Close()
	high, err := tokenDesktopPrincipal(linked)
	if err != nil {
		t.Fatal(err)
	}
	if !desktopTokensMatch(linked, high, medium) {
		t.Fatal("the UAC token was not bound to its original medium-integrity desktop")
	}
	otherSession := medium
	otherSession.session++
	if desktopTokensMatch(linked, high, otherSession) {
		t.Fatal("the UAC token was accepted for a different desktop session")
	}
}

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
	var session uint32
	if err := windows.ProcessIdToSessionId(uint32(os.Getpid()), &session); err != nil {
		t.Fatal(err)
	}
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if session != 0 {
		if err := verifyLaunchedDesktopController(incoming.conn, windows.CurrentProcess(), executable, session); err != nil {
			t.Fatal(err)
		}
	}
	if err := verifyLaunchedDesktopController(incoming.conn, windows.CurrentProcess(), executable, session+1); err == nil {
		t.Fatal("a matching process and executable were sufficient across console sessions")
	}
}
