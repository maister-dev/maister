---
title: "Repository and project packages"
description: "Browse project files, attach installed workflow packages, and use local package forks without changing an immutable upstream version."
---

The **Repository** and **Packages** tabs connect your source code to the
versioned workflows that operate on it. Project members can read both tabs.
Project admins attach and upgrade packages; global admins approve trust for
executable package revisions.

## Browse the repository

![Project repository browser](/assets/screens/en/project-repository.png)

Open **Project → Repository**. The file tree lists files tracked by Git in your
connected repository. Pick any file to inspect its contents and switch branches
to view the revision you need.

This browser is read-only. Each Run writes inside its own isolated working
copy, and reviewers inspect changes in the Run's Diff view. Untracked files and
files matching `.gitignore` do not appear here.

Repository access requires `readRepoFiles`. For a [remote project](/guides/register-a-project), the approved execution host reads Git. Check its connection and repository binding if a file, commit or diff is unavailable. Previously saved Run results can remain visible while a fresh Git read is unavailable. For a local project, check the repository path on the server.

## Update the local repository from origin

Use the update-from-origin action to fast-forward the checked-out branch from
your remote. Switch to that branch and commit or stash local edits first. If
local history has diverged, MAIster refuses the update rather than overwriting
commits. When the remote is unreachable or rejects credentials, MAIster shows a
retryable error so you can fix access and try again. This action updates the
main project checkout; to update a Run's working copy, use the
[Run Git panel](/guides/run-git).

## Attach a package to the project

![Packages attached to a project](/assets/screens/en/project-packages.png)

1. Open **Flow Studio → Sources** and refresh the source holding the package.
2. Install the package version you want. Installing saves an immutable snapshot
   without running any package code.
3. Return to **Project → Packages** and click **Attach package**.
4. Choose the installed package and version. Review its workflows, agents,
   skills, MCP templates, restrictions, schemas, and scripts.
5. Ask a global administrator to trust the version before running any
   executable scripts or hooks inside it.
6. Bind agent profiles and satisfy MCP requirements in the project tabs.

Each attachment applies to one project. Attaching, detaching, upgrading, or
downgrading updates runtime settings without touching tracked repository files.
To write package pins into your repository, run the separate
[configuration save](/guides/save-project-configuration). Runs already in
progress keep the versions they started with.

Under **Declared dependencies**, compare the version your project asked for
with what is installed. If an install failed, check the failed stage and error
message. A global administrator can retry the install or fix the package pin
while other dependencies finish on their own. See
[Package sources and versions](/guides/package-sources-and-versions) for full
recovery steps.

## Use a local package fork

Installed package versions stay read-only. To modify one:

1. Open the package in Flow Studio and click **Fork to edit**.
2. Edit the local copy in Studio, review the diff, and commit your changes.
3. Cut a new local build (**cut**) from that commit. The cut becomes a new
   immutable installation.
4. Attach that cut in **Project → Packages** and approve trust after review.

Your fork keeps its link to the upstream source. **Compare with upstream**
shows what changed; **Update fork from upstream** runs a three-way merge and
leaves any conflicts in the editor for you to resolve without overwriting local
history.

Attachments use the package name as their key. If you want both the upstream
package and your fork attached to the same project, rename the fork in Studio
before cutting the build.

## What a Run pins

When a Run starts, MAIster locks in the active package version and workflow
revision. Later package upgrades never alter that Run's graph, instructions,
evidence, or history. You cannot detach a package while an active Run still
depends on its revision.

## Related pages

- [Package sources and versions](/guides/package-sources-and-versions)
- [Flow Studio and package forks](/studio/flow-studio-and-packages)
- [AI assistant in Flow Studio](/studio/ai-assistant)
- [Project platform agents](/administration/project-platform-agents)
- [Project manifest](/reference/project-manifest)
