---
title: "Register a project"
description: "Connect an existing local or remote Git repository to MAIster without writing credentials to repository files."
---

Connect a repository so your team can run agents and workflows against its code while keeping credentials on the execution server.

## Prerequisites

- Administrator access to MAIster
- A Git repository reachable from the MAIster server
- A clean default branch
- Server credentials for cloning or fetching the repository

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

MAIster opens the new project once registration finishes. If the repository has no remote or needs an initial commit, the board displays the next Git step.

Open **Declared dependencies** to inspect packages, standalone Flows, and capability imports. MAIster installs them in the background after registration. If a dependency is unreachable, it stays in the list with its requested version and failure stage while the project remains usable and other dependencies finish.

A platform administrator can retry the failed item or edit a package's source, version, and subdirectory. Saving the pin queues a fresh installation. Choose **Register another** to connect the next repository.
