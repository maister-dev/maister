---
title: "Register a project"
description: "Connect an existing local or remote Git repository to MAIster without writing credentials to repository files."
---

Connect a repository so your team can run agents and workflows against its code while keeping credentials on the execution server.

## Prerequisites

- Administrator access to MAIster
- A Git repository reachable from the host that will check it out
- A clean default branch
- Git access configured on that host

## Register a repository on an execution host

Use **Remote host** when only an [enrolled host](/operations/execution-hosts) can reach the repository. The web service stores the Git address and reviewed revision. It needs no local directory or shared mount.

1. In **Add project**, choose **Remote host**, select the host and enter its Git address without credentials.
2. Choose **Inspect repository**. For a personal host, send the consent link to its owner. The page updates automatically. Complete registration within 15 minutes of the initial request. Retrying requires fresh owner approval and keeps the original deadline.
3. Check the branch and commit. Choose the project configuration, review the name and task key, then choose **Confirm and register**. Inspect again if the source has changed.
4. Check that the host confirmed access. If setup is paused, open project settings and review the host binding. For a personal host, add its owner to the project so they can offer the host for approval.

Keep the registration page until the result is known. If the connection drops, reopen it and refresh the status before starting another registration.

## Register an existing directory

1. Open **Projects → Add project**.
2. Choose the existing-directory mode.
3. Enter the absolute path to the repository.
4. Set a display name if you want one different from the folder name.
5. Submit the form and check the validation output.

If `maister.yaml` is missing, MAIster validates defaults in memory and saves the runtime configuration without creating a file. Your working tree stays clean. Follow [Save project configuration to Git](/guides/save-project-configuration) when you want a reviewed commit in the repository. If `maister.yaml` exists and fails validation, MAIster reports a configuration error and leaves the file untouched.

## Clone a remote repository

Pick a supported remote clone mode and enter the repository URL. Authenticate with server SSH configuration, a Git credential helper, an authenticated provider CLI, or the one-time credential field in the UI. MAIster uses those credentials for the clone and does not write them to `maister.yaml`.

## Validation

MAIster checks repository identity, path uniqueness, project slug, manifest structure, Flow bindings, and runner references. Fix every reported error before trying again. MAIster does not substitute another repository, Flow, or runner on your behalf.

## After registration

For local modes, MAIster opens the new project once registration finishes. For **Remote host**, the registration page stays open with a receipt linking to the new project, its current binding state, and the next approval step (Members or Project settings). If a repository has no remote or needs an initial commit, the board displays the next Git step.

Open **Declared dependencies** to inspect packages, standalone Flows, and capability imports. MAIster installs them in the background after registration. If a dependency is unreachable, it stays in the list with its requested version and failure stage while the project remains usable and other dependencies finish.

A platform administrator can retry the failed item or edit a package's source, version, and subdirectory. Saving the pin queues a fresh installation. Choose **Register another** to connect the next repository.
