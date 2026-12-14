package main

import (
	"context"
	"errors"
	"io/fs"
	"os/exec"
	"testing"
	"time"
)

func TestDelayedPrivatePipe(t *testing.T) {
	exited := make(chan error, 1)
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	attempts := 0
	err := waitForBackend(ctx, exited, func(context.Context) error {
		attempts++
		if attempts == 1 {
			return &fs.PathError{Op: "open", Path: "private", Err: fs.ErrNotExist}
		}
		return nil
	})
	if err != nil || attempts != 2 {
		t.Fatalf("delayed backend: attempts=%d, err=%v", attempts, err)
	}
	err = waitForBackend(ctx, exited, func(context.Context) error { return fs.ErrPermission })
	if !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("peer refusal: %v", err)
	}
	err = waitForBackend(ctx, exited, func(context.Context) error { exited <- errors.New("child quit"); return fs.ErrNotExist })
	if err == nil || ctx.Err() != nil {
		t.Fatalf("expected early child failure: %v", err)
	}
	cancel()
	err = waitForBackend(ctx, exited, func(context.Context) error { t.Fatal("probed past deadline"); return nil })
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation: %v", err)
	}
}

func TestSpentInvitationRefusal(t *testing.T) {
	err := &exec.ExitError{Stderr: []byte("private diagnostic (invitation_already_used)")}
	if got := connectorRefusal(err); got != "Connector refused: invitation_already_used" {
		t.Fatalf("expected only the safe spent invitation reason, got %q", got)
	}
}
