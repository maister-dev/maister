//go:build windows

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestConnectorControlStreamsRemainBounded(t *testing.T) {
	var output connectorControlOutput
	var diagnostic connectorControlDiagnostic
	data := bytes.Repeat([]byte("x"), connectorControlLimit)
	if written, err := output.Write(data); written != connectorControlLimit || err != nil {
		t.Fatalf("valid control output rejected: %d, %v", written, err)
	}
	if written, err := output.Write([]byte("x")); written != 0 || err == nil || len(output.data) != connectorControlLimit {
		t.Fatal("an oversized control response was retained")
	}
	if _, err := diagnostic.Write(data); err != nil {
		t.Fatal(err)
	}
	marker := []byte("Connector refused: TLS certificate validation failed")
	if _, err := diagnostic.Write(marker); err != nil {
		t.Fatal(err)
	}
	if len(diagnostic.data) != connectorControlLimit || !bytes.HasSuffix(diagnostic.data, marker) {
		t.Fatal("bounded diagnostics lost the final refusal")
	}
}

func TestProtectedDirectoryPolicy(t *testing.T) {
	expected, err := securityDescriptor(releasePolicy)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		users string
		valid bool
	}{
		{"(A;OICI;GRGX;;;BU)", true},
		{"(A;;FRFX;;;BU)(A;OICIIO;GRGX;;;BU)", true},
		{"(A;OICI;GRGWGX;;;BU)", false},
		{"(A;;FRFX;;;BU)", false},
		{"(A;OICI;FRFX;;;WD)", false},
	} {
		actual, err := securityDescriptor("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)" + tc.users)
		if err != nil {
			t.Fatal(err)
		}
		if (verifyPolicy(actual, expected) == nil) != tc.valid {
			t.Errorf("unexpected policy decision for %s", tc.users)
		}
	}
}

func TestOperatorUpgrade(t *testing.T) {
	dir := t.TempDir()
	source, target := filepath.Join(dir, "source.exe"), filepath.Join(dir, "shim.exe")
	for _, value := range []string{"first", "second"} {
		if err := os.WriteFile(source, []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
		if err := copyExecutable(source, target); err != nil {
			t.Fatal(err)
		}
		if got, err := os.ReadFile(target); err != nil || string(got) != value {
			t.Fatalf("installed %q, %v", got, err)
		}
	}
	if err := copyExecutable(source, dir); err == nil {
		t.Fatal("directory accepted as a launcher")
	}
}

func TestPinnedServiceRuntime(t *testing.T) {
	t.Setenv("NoDe_OpTions", "bad")
	t.Setenv("Node_Path", "bad")
	t.Setenv("Path", "system-tools")
	t.Setenv("MAISTER_STRUCTURED_ASK_FILE_RUNNERS", "claude:claude-sonnet-4-6")
	dir := t.TempDir()
	node := filepath.Join(dir, "runtime", "node.exe")
	command := childCommand(node, dir, dir, "--service-gate", "--workload-pipe")
	found := false
	foundRunners := false
	for _, value := range command.Env {
		name, data, _ := strings.Cut(value, "=")
		switch strings.ToUpper(name) {
		case "NODE_PATH", "NODE_OPTIONS":
			t.Fatalf("inherited %s", name)
		case "MAISTER_STRUCTURED_ASK_FILE_RUNNERS":
			if data != "claude:claude-sonnet-4-6" {
				t.Fatalf("unexpected runners env %q", data)
			}
			foundRunners = true
		case "PATH":
			if found || data != filepath.Dir(node)+";"+filepath.Join(dir, "supervisor", "node_modules", ".bin")+";system-tools" {
				t.Fatal("service tool search path was not pinned")
			}
			found = true
		}
	}
	if !found {
		t.Fatal("missing search path")
	}
	if !foundRunners {
		t.Fatal("workload did not inherit MAISTER_STRUCTURED_ASK_FILE_RUNNERS")
	}
	connectorCmd := childCommand(node, dir, dir, "--service-gate", "--connector")
	for _, value := range connectorCmd.Env {
		name, _, _ := strings.Cut(value, "=")
		if strings.EqualFold(name, "MAISTER_STRUCTURED_ASK_FILE_RUNNERS") {
			t.Fatal("connector unexpectedly inherited MAISTER_STRUCTURED_ASK_FILE_RUNNERS")
		}
	}
}

func TestPublishObject(t *testing.T) {
	// Match the canonical state root used by the workload even when TEMP uses an 8.3 alias.
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "runtime-objects")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "00000000-0000-0000-0000-000000000001.1")
	for _, suffix := range []string{".tmp", ".1.partial"} {
		source := target + suffix
		if err := os.WriteFile(source, []byte(suffix), 0600); err != nil {
			t.Fatal(err)
		}
		if err := run([]string{"publish-object", source, target}); err != nil {
			t.Fatal(err)
		}
		if got, err := os.ReadFile(target); err != nil || string(got) != suffix {
			t.Fatalf("unexpected published content %q, %v", got, err)
		}
	}
	if err := publishObject(target, target); err == nil {
		t.Fatal("sealed object accepted as staging file")
	}
}
