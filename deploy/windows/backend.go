package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os/exec"
	"strings"
	"time"
)

// Only an absent pipe is a normal startup race. Ownership failures are terminal.
func waitForBackend(ctx context.Context, exited <-chan error, probe func(context.Context) error) error {
	for {
		select {
		case err := <-exited:
			return fmt.Errorf("workload exited before opening its private pipe: %v", err)
		case <-ctx.Done():
			return fmt.Errorf("waiting for private workload pipe: %w", ctx.Err())
		default:
		}
		err := probe(ctx)
		if !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		select {
		case err := <-exited:
			return fmt.Errorf("workload exited before opening its private pipe: %v", err)
		case <-ctx.Done():
			return fmt.Errorf("waiting for private workload pipe: %w", ctx.Err())
		case <-time.After(50 * time.Millisecond):
		}
	}
}

func connectorRefusal(err error) string {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		for _, reason := range []string{
			"invitation_expired", "invitation_cancelled", "instance_mismatch", "invitation_invalid",
			"invitation_already_used", "enrollment_identity_conflict", "TLS certificate validation failed",
			"credential_revoked", "enrollment_pending_redemption", "workload_store_conflict",
			"Expected a versioned MAIster invitation", "different origin or workload store", "temporarily unavailable",
			"Personal registration is disabled on this instance", "This Web version does not support browser authorization",
			"supervisor start was superseded by a service stop",
		} {
			if strings.Contains(string(exit.Stderr), reason) {
				return "Connector refused: " + reason
			}
		}
	}
	return "The connector refused the operation. Check service status and the protected service log."
}
