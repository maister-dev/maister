package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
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
