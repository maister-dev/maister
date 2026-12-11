//go:build windows

package main

import (
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"regexp"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	jobQueryRight     = 4
	jobTerminateRight = 8
)

var (
	openJob  = windows.NewLazySystemDLL("kernel32.dll").NewProc("OpenJobObjectW")
	bootInfo = windows.NewLazySystemDLL("ntdll.dll").NewProc("NtQuerySystemInformation")
	jobToken = regexp.MustCompile(`^[a-f0-9]{32}$`)
)

type ownedProcess struct {
	job      windows.Handle
	gate     io.WriteCloser
	done     <-chan error
	closeJob sync.Once
}

func createKillJob(name *uint16) (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, name)
	if err != nil {
		return 0, err
	}
	settings := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	settings.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&settings)), uint32(unsafe.Sizeof(settings))); err != nil {
		windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

func assignProcess(job windows.Handle, pid uint32) error {
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	return windows.AssignProcessToJobObject(job, process)
}

func startOwned(cmd *exec.Cmd) (*ownedProcess, error) {
	job, err := createKillJob(nil)
	if err != nil {
		return nil, err
	}
	gate, err := cmd.StdinPipe()
	if err != nil {
		windows.CloseHandle(job)
		return nil, err
	}
	cmd.Stdout, cmd.Stderr = log.Writer(), log.Writer()
	if err := cmd.Start(); err != nil {
		gate.Close()
		windows.CloseHandle(job)
		return nil, err
	}
	if err := assignProcess(job, uint32(cmd.Process.Pid)); err != nil {
		gate.Close()
		cmd.Process.Kill()
		cmd.Wait()
		windows.CloseHandle(job)
		return nil, fmt.Errorf("assign gated service process to Job Object: %w", err)
	}
	done := make(chan error, 1)
	owner := &ownedProcess{job: job, gate: gate, done: done}
	go func() {
		done <- cmd.Wait()
		close(done)
		owner.terminate()
	}()
	if _, err := gate.Write([]byte{1}); err != nil {
		owner.terminate()
		return nil, err
	}
	return owner, nil
}

func (p *ownedProcess) terminate() {
	p.closeJob.Do(func() {
		if err := windows.CloseHandle(p.job); err != nil {
			log.Printf("close service job: %v", err)
		}
	})
}

func (p *ownedProcess) stop() error {
	if err := p.gate.Close(); err != nil && !errors.Is(err, os.ErrClosed) {
		return err
	}
	select {
	case <-p.done:
		return nil
	case <-time.After(23 * time.Second):
		p.terminate()
	}
	select {
	case <-p.done:
		return nil
	case <-time.After(3 * time.Second):
		return errors.New("service child did not exit after closing its Job Object")
	}
}

func openNamedJob(name *uint16, rights uintptr) (windows.Handle, error) {
	result, _, err := openJob.Call(rights, 0, uintptr(unsafe.Pointer(name)))
	if result == 0 {
		return 0, err
	}
	return windows.Handle(result), nil
}

func jobCommand(args []string) error {
	if !jobToken.MatchString(args[1]) {
		return errors.New("invalid native process ownership token")
	}
	name, err := windows.UTF16PtrFromString(`Global\MAIsterSupervisorJob-` + args[1])
	if err != nil {
		return err
	}
	switch args[0] {
	case "job-own":
		if len(args) != 3 {
			return errors.New("process ownership requires a gated process ID")
		}
		pid, err := getPID(args[2])
		if err != nil {
			return err
		}
		job, err := createKillJob(name)
		if err != nil {
			return err
		}
		defer windows.CloseHandle(job)
		if err := assignProcess(job, pid); err != nil {
			return err
		}
		if _, err := fmt.Fprintln(os.Stdout, "ready"); err != nil {
			return err
		}
		// The workload parent owns the guard's stdin. Its death closes the job.
		_, err = io.Copy(io.Discard, os.Stdin)
		return err
	case "job-state", "job-terminate":
		const queryAndTerminate = jobQueryRight | jobTerminateRight
		rights := uintptr(jobQueryRight)
		if args[0] == "job-terminate" {
			rights = queryAndTerminate
		}
		job, err := openNamedJob(name, rights)
		if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
			fmt.Println("retired")
			return nil
		}
		if err != nil {
			return err
		}
		defer windows.CloseHandle(job)
		if args[0] == "job-terminate" {
			return windows.TerminateJobObject(job, 1)
		}
		result := struct {
			totalUser, totalKernel, periodUser, periodKernel                 int64
			pageFaults, totalProcesses, activeProcesses, terminatedProcesses uint32
		}{}
		if err := windows.QueryInformationJobObject(job, windows.JobObjectBasicAccountingInformation,
			uintptr(unsafe.Pointer(&result)), uint32(unsafe.Sizeof(result)), nil); err != nil {
			return err
		}
		if result.activeProcesses == 0 {
			fmt.Println("retired")
		} else {
			fmt.Println("active")
		}
		return nil
	default:
		return errors.New("unknown native process action")
	}
}

func printBootIdentity() error {
	// SystemBootEnvironmentInformation begins with the boot loader's BootIdentifier GUID.
	const systemBootEnvironmentInformation = 90
	var info [32]byte
	var size uint32
	status, _, _ := bootInfo.Call(systemBootEnvironmentInformation, uintptr(unsafe.Pointer(&info[0])),
		uintptr(len(info)), uintptr(unsafe.Pointer(&size)))
	if status != 0 || size < 16 {
		return fmt.Errorf("read Windows boot identity (NTSTATUS %#x)", status)
	}
	fmt.Printf("%x\n", info[:16])
	return nil
}
