import type { FilesystemOperation } from "@/test-support/filesystem-ownership";

// D10 (AB-16): the operation-scoped filesystem ownership inventory of the
// web tier. Every entry names ONE callsite — source file, enclosing function,
// resolved callee and operation (plus the literal command for a spawn) — and
// the ownership class the manager holds for it. There is no file-level
// exemption: a new callsite in an already classified file needs its own line.
//
// Wrappers are exported production functions that perform a filesystem effect
// (directly or through local helpers). Each is listed with the class it
// serves and whether it is PATH-GENERIC — the caller chooses the location, so
// every call of it is enumerated per caller (e.g. `atomicWriteJson`). Calls of
// non-path-generic wrappers are covered by the wrapper's own callsites.
//
// Maintenance: `runtime-data-boundary-inventory.test.ts` prints every
// unclassified callsite as the tuple to add here. Classes:
//   manager-flow-state   flow/config/run-input state the manager owns
//   manager-evidence     the Evaluation Lab evidence store
//   manager-response-spool bounded processing of received HTTP bytes
//   repository-worktree  git, worktree, package and capability materialization
//                        on the shared checkout, retained until Stage C
//   migration-tooling    Drizzle migration files (operator CLI + boot check)
//   operator-import      the Stage A history importer (explicit authority)
//   build-tooling        build/CI scripts that never run in the web process
//   supervisor-runtime   host-private runtime bytes/state — FORBIDDEN here
export type FilesystemOwnershipClass =
  | "manager-flow-state"
  | "manager-evidence"
  | "manager-response-spool"
  | "repository-worktree"
  | "migration-tooling"
  | "operator-import"
  | "build-tooling"
  | "supervisor-runtime";

export type FilesystemOwnershipEntry = Readonly<{
  source: string;
  enclosing: string;
  callee: string;
  operation: FilesystemOperation;
  command: string | null;
  class: FilesystemOwnershipClass;
  rationale: string;
  authority?: string;
  lifetime?: string;
}>;

export type FilesystemWrapperEntry = Readonly<{
  wrapper: string;
  class: FilesystemOwnershipClass;
  pathGeneric: boolean;
}>;

type CallsiteTuple = readonly [
  enclosing: string,
  callee: string,
  operation: FilesystemOperation,
  command?: string | null,
];

type Authority = Readonly<{ authority: string; lifetime: string }>;
const vaultCutoverAuthority: Authority = {
  authority:
    "Vault operator CLI with the configured legacy root and a current database administrator for mutations",
  lifetime:
    "One dry-run, import, activation or separately authorized cleanup invocation during vault cutover",
};

function classified(
  source: string,
  ownership: FilesystemOwnershipClass,
  rationale: string,
  callsites: readonly CallsiteTuple[],
  authority?: Authority,
): FilesystemOwnershipEntry[] {
  return callsites.map(([enclosing, callee, operation, command]) => ({
    source,
    enclosing,
    callee,
    operation,
    command: command ?? null,
    class: ownership,
    rationale,
    ...(authority ?? {}),
  }));
}

function wrappers(
  module: string,
  ownership: FilesystemOwnershipClass,
  functions: readonly (readonly [name: string, pathGeneric: boolean])[],
): FilesystemWrapperEntry[] {
  return functions.map(([name, pathGeneric]) => ({
    wrapper: `${module}#${name}`,
    class: ownership,
    pathGeneric,
  }));
}

export const filesystemOwnershipInventory: readonly FilesystemOwnershipEntry[] =
  [
    ...classified(
      "lib/memory-authoring/settings.ts",
      "manager-flow-state",
      "Read the application-bundled memory authoring guide from the control plane installation or checkout.",
      [["readBundledFile", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "scripts/split-finalized-recording.ts",
      "build-tooling",
      "Split an explicit local finalized recording into exclusive files in a newly created producer directory. Web never invokes this CLI.",
      [
        ["<module>", "node:fs/promises.open", "open"],
        ["<module>", "node:fs/promises.mkdir", "write"],
        ["writeExclusive", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "lib/media-review/pdf-page.ts",
      "manager-response-spool",
      "Rasterize already authorized bytes through standard input in a bounded namespace with read-only renderer dependencies.",
      [["invokePdfRenderer", "node:child_process.spawn", "spawn", "/usr/bin/bwrap"]],
    ),
    ...classified(
      "lib/local-packages/sync.ts",
      "repository-worktree",
      "Validate the merged draft declarations before advancing the upstream package revision.",
      [
        [
          "deliveryMergeConflict",
          "lib/packages/manifest.ts#loadMaisterPackageManifest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "../runtime/package-skill-tree.ts",
      "repository-worktree",
      "Project and digest the selected skill tree under the prepared package or session view.",
      [
        ["confinedPackageSkillPath", "node:fs/promises.realpath", "stat"],
        ["packageSkillSourceDigest", "node:fs/promises.realpath", "stat"],
        ["visit", "node:fs/promises.lstat", "stat"],
        ["visit", "node:fs/promises.readFile", "read"],
        ["visit", "node:fs/promises.readdir", "list"],
        ["<object>.directory", "node:fs/promises.mkdir", "write"],
        ["<object>.file", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "../runtime/git-preview-objects.ts",
      "repository-worktree",
      "Create a disposable object store beside the temporary index for an authorized worktree read.",
      [
        ["isolatedGitPreviewObjects", "node:fs/promises.mkdir", "write"],
        ["isolatedGitPreviewObjects", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "lib/agents/package-contract.ts",
      "repository-worktree",
      "Inspect the declared skill and MCP references in a local package before cutting the revision.",
      [
        ["assertPackageOperationalContracts", "node:fs/promises.lstat", "stat"],
        [
          "assertPackageOperationalContracts",
          "node:fs/promises.readFile",
          "read",
        ],
      ],
    ),
    ...classified(
      "lib/capabilities/capture-package-delivery.ts",
      "repository-worktree",
      "Read the adopted package roots to pin the skill inventory at admission.",
      [
        [
          "capturePackageDeliveryFiles",
          "../runtime/package-skill-tree.ts#packageSkillSourceDigest",
          "wrapper",
        ],
        ["capturePackageDeliveryFiles", "node:fs/promises.lstat", "stat"],
        ["capturePackageDeliveryFiles", "node:fs/promises.readdir", "list"],
      ],
    ),
    ...classified(
      "lib/capabilities/materialize-bundle.ts",
      "repository-worktree",
      "Stage immutable inputs from attached packages for the Run checkout.",
      [
        [
          "materializeBundleSet",
          "lib/capabilities/package-skills.ts#stagePackageSkillInputs",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/capabilities/materialize.ts",
      "repository-worktree",
      "Write the effective capability profile into the owned Run or attempt workspace.",
      [
        [
          "materializeCapabilityProfile",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/capabilities/package-skills.ts",
      "repository-worktree",
      "Copy and verify pinned package members under the selected checkout and publish the session discovery tree.",
      [
        [
          "<object>.filter",
          "../runtime/package-skill-tree.ts#confinedPackageSkillPath",
          "wrapper",
        ],
        ["stagePackageSkillInputs", "node:fs/promises.realpath", "stat"],
        ["<object>.materialize", "node:fs/promises.mkdtemp", "write"],
        ["<object>.materialize", "node:fs/promises.rename", "write"],
        ["<object>.materialize", "node:fs/promises.rm", "remove"],
        [
          "materializePackageSessionSkills",
          "../runtime/package-skill-tree.ts#packageSkillTreeDigest",
          "wrapper",
        ],
        ["materializePackageSessionSkills", "node:fs/promises.cp", "write"],
        ["materializePackageSessionSkills", "node:fs/promises.readdir", "list"],
        ["materializeSelectedPackageSkills", "node:fs/promises.cp", "write"],
        [
          "materializeSelectedPackageSkills",
          "../runtime/package-skill-tree.ts#packageSkillTreeDigest",
          "wrapper",
        ],
        [
          "materializePackageSessionSkills",
          "../runtime/package-skill-tree.ts#projectPackageSkillTree",
          "wrapper",
        ],
        [
          "materializePackageSessionSkills",
          "../runtime/package-skill-tree.ts#projectedPackageSkillDigests",
          "wrapper",
        ],
        ["stagePackageSkillInputs", "node:fs/promises.cp", "write"],
        [
          "witnessPackageSkillView",
          "../runtime/package-skill-tree.ts#packageSkillTreeDigest",
          "wrapper",
        ],
        ["witnessPackageSkillView", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/flows/graph/runner/capabilities.ts",
      "repository-worktree",
      "Prepare the selected skill view for the current Run and node attempt.",
      [
        [
          "materializeNodeCapabilities",
          "lib/capabilities/package-skills.ts#materializePackageSessionSkills",
          "wrapper",
        ],
        [
          "materializeNodeCapabilities",
          "lib/capabilities/package-skills.ts#witnessPackageSkillView",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/local-packages/catalog-operation.ts",
      "repository-worktree",
      "Read and apply reviewed package draft changes and their recovery journal under the draft lock.",
      [
        ["applyCatalogPreview", "lib/atomic.ts#atomicWriteJson", "wrapper"],
        [
          "inspectChange",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        ["inspectChange", "node:fs/promises.lstat", "stat"],
        ["optionalText", "node:fs/promises.readFile", "read"],
        ["previewCatalogImport", "lib/atomic.ts#atomicWriteJson", "wrapper"],
        ["previewCatalogImport", "node:fs/promises.lstat", "stat"],
        ["previewCatalogImport", "node:fs/promises.mkdir", "write"],
        ["previewCatalogImport", "node:fs/promises.readdir", "list"],
        ["previewCatalogImport", "node:fs/promises.rm", "remove"],
        [
          "readDraft",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        ["readRegularDraftFile", "node:fs/promises.lstat", "stat"],
        ["readRegularDraftFile", "node:fs/promises.readFile", "read"],
        ["reconcileCatalogApply", "lib/atomic.ts#atomicWriteJson", "wrapper"],
        ["reconcileCatalogApply", "lib/atomic.ts#atomicWriteText", "wrapper"],
        ["reconcileCatalogApply", "node:fs/promises.realpath", "stat"],
        ["reconcileCatalogApply", "node:fs/promises.rm", "remove"],
        ["removeDeletedDraftCatalog", "node:fs/promises.rm", "remove"],
        ["walk", "node:fs.createReadStream", "read"],
        ["walk", "node:fs/promises.readdir", "list"],
      ],
    ),
    ...classified(
      "lib/agent-memory-vault/import-legacy.ts",
      "operator-import",
      "Resolve the configured legacy root at the operator import boundary. Source reads use only confined inventory or retained receipt paths.",
      [
        ["importLegacyAgentMemory", "node:fs/promises.realpath", "stat"],
        [
          "importLegacyAgentMemory",
          "lib/agent-memory-vault/legacy-source.ts#readLegacyMemoryText",
          "wrapper",
        ],
        [
          "inventory",
          "lib/agent-memory-vault/legacy-source.ts#legacyDirectories",
          "wrapper",
        ],
        [
          "inventory",
          "lib/agent-memory-vault/legacy-source.ts#readLegacyMemoryText",
          "wrapper",
        ],
        [
          "importSource",
          "lib/agent-memory-vault/legacy-source.ts#readLegacyMemoryText",
          "wrapper",
        ],
        [
          "activate",
          "lib/agent-memory-vault/legacy-source.ts#readLegacyMemoryText",
          "wrapper",
        ],
        [
          "cleanup",
          "lib/agent-memory-vault/legacy-source.ts#cleanupLegacyMemoryText",
          "wrapper",
        ],
      ],
      vaultCutoverAuthority,
    ),
    ...classified(
      "lib/agent-memory-vault/legacy-source.ts",
      "operator-import",
      "Inventory the legacy vault within an explicitly configured root. Remove only exact, previously verified sources during operator cleanup.",
      [
        ["assertAncestors", "node:fs/promises.lstat", "stat"],
        ["legacyDirectories", "node:fs/promises.lstat", "stat"],
        ["legacyDirectories", "node:fs/promises.realpath", "stat"],
        ["legacyDirectories", "node:fs/promises.readdir", "list"],
        ["readConfinedPayload", "node:fs/promises.lstat", "stat"],
        ["readConfinedPayload", "node:fs/promises.open", "open"],
        ["readConfinedPayload", "node:fs.constants", "unresolved"],
        ["readConfinedPayload", "node:fs/promises.realpath", "stat"],
        ["cleanupLegacyMemoryText", "node:fs/promises.unlink", "remove"],
      ],
      vaultCutoverAuthority,
    ),
    ...classified(
      "scripts/import-agent-memory-vault.ts",
      "operator-import",
      "Operator command takes only the configured legacy root. Database activation and verified receipts gate cleanup.",
      [
        [
          "main",
          "lib/agent-memory-vault/import-legacy.ts#importLegacyAgentMemory",
          "wrapper",
        ],
      ],
      vaultCutoverAuthority,
    ),
    ...classified(
      "lib/stand-operations/authority-runtime.ts",
      "manager-flow-state",
      "Read operator-configured TLS files at manager boot for the stand authority listener; no request or supervisor path is accepted",
      [["startConfiguredStandAuthority", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "lib/specialist-assignments/store.ts",
      "repository-worktree",
      "Assignment creation reads only the trusted immutable package pin to verify frozen standing instructions; no supervisor runtime path is accepted",
      [["validateStandingDefinition", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "../runtime/process-group.ts",
      "repository-worktree",
      "Read-only native group observation for the Web caller's reviewed repository Git owner; accepts no filesystem path and never reads supervisor runtime data",
      [["inspectProcessGroup", "node:child_process.execFile", "spawn", "ps"]],
    ),
    ...classified(
      "lib/agents/finalization/post-commit-cleanup.ts",
      "repository-worktree",
      "Accepted terminal cleanup uses the same physical preparation owner before removing its plain runtime overlay",
      [
        [
          "cleanupAcceptedResources",
          "lib/gc/plain-agent-directory-gc.ts#removeOwnedPlainAgentDirectory",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/tasks/launch-agent-definition.ts",
      "manager-flow-state",
      "Agent package captures validate exact copied bytes and manager ancestry before consumption or release",
      [
        [
          "captureTaskAgentDefinition",
          "lib/tasks/launch-capability-materialization.ts#captureAcceptedDirectory",
          "wrapper",
        ],
        [
          "captureTaskAgentDefinition",
          "lib/tasks/launch-capability-materialization.ts#assertCapturedProjectionSymlinks",
          "wrapper",
        ],
        [
          "captureTaskAgentDefinition",
          "lib/tasks/launch-capture-path.ts#assertManagedCapturePath",
          "wrapper",
        ],
        [
          "assertCurrentPath",
          "lib/tasks/launch-capture-path.ts#assertManagedCapturePath",
          "wrapper",
        ],
        [
          "release",
          "lib/tasks/launch-capture-path.ts#assertManagedCapturePath",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/tasks/launch-flow-assets.ts",
      "manager-flow-state",
      "Private Flow sources remain rooted in canonical manager storage and keep their immutable preparation witness",
      [
        ["assetPaths", "node:fs/promises.realpath", "stat"],
        [
          "prepareTaskLaunchFlowAssets",
          "lib/tasks/launch-capability-materialization.ts#captureAcceptedDirectory",
          "wrapper",
        ],
        [
          "assertManagedAssetPaths",
          "lib/tasks/launch-capture-path.ts#assertManagedCapturePath",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/tasks/launch-capture-path.ts",
      "manager-flow-state",
      "Configured root aliases are canonicalized while every managed child component rejects symlinks",
      [["assertManagedCapturePath", "node:fs/promises.realpath", "stat"]],
    ),
    ...classified(
      "lib/tasks/launch-capability-materialization.ts",
      "repository-worktree",
      "Capability capture effects and cleanup revalidate manager containment before filesystem use",
      [
        [
          "withTaskLaunchCapabilityBundles",
          "lib/tasks/launch-capture-path.ts#assertManagedCapturePath",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/agents/admission.ts",
      "repository-worktree",
      "Agent preparation writes only its owned checkout or runtime overlay under the durable workspace fence",
      [
        ["runAdmissionAllocation", "node:fs/promises.mkdir", "write"],
        ["activateOrWakeAdmittedRun", "node:fs/promises.mkdir", "write"],
      ],
    ),
    ...classified(
      "lib/capabilities/materialize-bundle.ts",
      "repository-worktree",
      "Explicit verified capability sources materialize only managed checkout artifact directories",
      [
        [
          "copyCapturedBundleArtifactsToWorktree",
          "node:fs/promises.cp",
          "write",
        ],
        ["copyBundleArtifacts", "node:fs/promises.mkdir", "write"],
        ["copyBundleArtifacts", "node:fs/promises.readdir", "list"],
      ],
    ),
    ...classified(
      "lib/tasks/launch-agent-definition.ts",
      "repository-worktree",
      "Accepted package identity and private capture are resolved before model dispatch under the preparation owner",
      [
        ["captureTaskAgentDefinition", "node:fs/promises.mkdir", "write"],
        ["captureTaskAgentDefinition", "node:fs/promises.mkdtemp", "write"],
        ["release", "node:fs/promises.rm", "remove"],
        ["readTaskAgentDefinitionSource", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/tasks/agent-attachment-digest.ts",
      "repository-worktree",
      "Read-only installed package content identity is computed during direct task-agent preflight outside SQL transactions",
      [
        [
          "taskAgentPackageContentDigest",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/agents/writable-resume-snapshot.ts",
      "repository-worktree",
      "Compute bounded parked writable worktree state digests (including nested git repos) for assigned primary agent sessions",
      [
        [
          "computeLocalWorktreeStateDigest",
          "node:fs/promises.lstat",
          "stat",
        ],
        [
          "computeLocalWorktreeStateDigest",
          "node:fs/promises.realpath",
          "stat",
        ],
        [
          "computeLocalWorktreeStateDigest",
          "../runtime/writable-checkpoint.ts#digestWritableEntries",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "../runtime/writable-checkpoint.ts",
      "repository-worktree",
      "Hash bounded working-tree bytes on the owning host, including nested checkouts",
      [
        [
          "digestWritableEntries",
          "node:fs.constants.O_NOFOLLOW",
          "unresolved",
        ],
        [
          "digestWritableEntries",
          "node:fs.constants.O_NONBLOCK",
          "unresolved",
        ],
        [
          "digestWritableEntries",
          "node:fs.constants.O_RDONLY",
          "unresolved",
        ],
        ["hashEntry", "node:fs/promises.lstat", "stat"],
        ["hashEntry", "node:fs/promises.readlink", "read"],
        ["hashEntry", "node:fs/promises.open", "open"],
        ["hashEntry", "node:fs/promises.realpath", "stat"],
        ["hashEntry", "node:fs/promises.readdir", "list"],
        [
          "hashEntry",
          "../runtime/writable-checkpoint-git.ts#inspectConfinedNestedGit",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "../runtime/writable-checkpoint-git.ts",
      "repository-worktree",
      "Validate confined nested .git pointers and commondirs while snapshotting writable checkouts",
      [
        ["readBoundedSmallTextFile", "node:fs/promises.open", "open"],
        ["validateNestedCommonDir", "node:fs/promises.lstat", "stat"],
        ["validateNestedCommonDir", "node:fs/promises.realpath", "stat"],
        ["inspectConfinedNestedGit", "node:fs/promises.realpath", "stat"],
        ["inspectConfinedNestedGit", "node:fs/promises.lstat", "stat"],
      ],
    ),
    ...classified(
      "lib/agents/writable-resume-verify.ts",
      "repository-worktree",
      "Check the parked checkout directory before resuming an assigned primary agent",
      [
        [
          "verifyAssignedPrimaryResumePreconditions",
          "node:fs/promises.lstat",
          "stat",
        ],
      ],
    ),
    ...classified(
      "lib/capabilities/selected-skills.ts",
      "repository-worktree",
      "Discover and validate pinned package skills for explicit per-project agent skill selection without reading host runtime state",
      [
        ["safeLstat", "node:fs/promises.lstat", "stat"],
        [
          "assertSafeSelectedSkillDirectory",
          "node:fs/promises.realpath",
          "stat",
        ],
        ["scan", "node:fs/promises.readdir", "list"],
        ["scan", "node:fs/promises.lstat", "stat"],
        ["scan", "node:fs/promises.realpath", "stat"],
        [
          "assertSafeSelectedSkillDirectory",
          "../runtime/package-skill-tree.ts#packageSkillTreeDigest",
          "wrapper",
        ],
        [
          "listAvailableProjectPackageSkills",
          "node:fs/promises.readdir",
          "list",
        ],
        ["resolveAgentSelectedSkills", "node:fs/promises.readdir", "list"],
      ],
    ),
    ...classified(
      "lib/tasks/launch-capability-materialization.ts",
      "repository-worktree",
      "Private content-verified package captures never read execution-host runtime; removal targets only the owned capture",
      [
        ["captureAcceptedDirectory", "node:fs/promises.cp", "write"],
        ["captureAcceptedDirectory", "node:fs/promises.lstat", "stat"],
        [
          "captureAcceptedDirectory",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        ["withTaskLaunchCapabilityBundles", "node:fs/promises.mkdir", "write"],
        [
          "withTaskLaunchCapabilityBundles",
          "node:fs/promises.mkdtemp",
          "write",
        ],
        ["withTaskLaunchCapabilityBundles", "node:fs/promises.rm", "remove"],
        ["readInternalDirectorySymlinks", "node:fs/promises.readdir", "list"],
        ["readInternalDirectorySymlinks", "node:fs/promises.readlink", "read"],
        ["readInternalDirectorySymlinks", "node:fs/promises.realpath", "stat"],
        ["assertCapturedProjectionSymlinks", "node:fs/promises.lstat", "stat"],
        [
          "assertCapturedProjectionSymlinks",
          "node:fs/promises.readlink",
          "read",
        ],
      ],
    ),
    ...classified(
      "lib/tasks/launch-flow-assets.ts",
      "manager-flow-state",
      "Manager-owned Flow source captures and witnesses freeze the exact scripts and schemas consumed by the Run",
      [
        [
          "flowAssetContentDigest",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        ["assertAssetWitness", "node:fs/promises.readFile", "read"],
        ["removeTaskLaunchFlowAssets", "node:fs/promises.rm", "remove"],
        ["prepareTaskLaunchFlowAssets", "node:fs/promises.mkdir", "write"],
        [
          "prepareTaskLaunchFlowAssets",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
        ["exists", "node:fs/promises.lstat", "stat"],
      ],
    ),
    ...classified(
      "scripts/generate-task-launch-json.ts",
      "build-tooling",
      "Build-time public launch schema export; never accesses execution-host runtime",
      [
        ["<module>", "node:fs/promises.readFile", "read"],
        ["<module>", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "lib/tasks/launch-preparation-cleanup.ts",
      "repository-worktree",
      "Unbound closed preparation cleanup validates the owned managed checkout under the repository mutation fence",
      [
        ["present", "node:fs/promises.lstat", "stat"],
        [
          "assertPristine",
          "lib/worktree-provenance.ts#assertWorktreeProvenancePristine",
          "wrapper",
        ],
        ["assertManagedPath", "node:fs/promises.realpath", "stat"],
      ],
    ),
    ...classified(
      "lib/worktree-provenance.ts",
      "repository-worktree",
      "Pristine cleanup checks read only platform-owned metadata in the already fenced checkout",
      [
        [
          "assertWorktreeProvenancePristine",
          "node:fs/promises.readdir",
          "list",
        ],
        [
          "assertWorktreeProvenancePristine",
          "node:fs/promises.readFile",
          "read",
        ],
      ],
    ),
    ...classified(
      "lib/tasks/launch-capabilities.ts",
      "repository-worktree",
      "Read-only content identities of installed capability bundles freeze the accepted request before its DB transaction",
      [
        [
          "capabilityContentDigest",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/tasks/launch-execution.ts",
      "repository-worktree",
      "Intent-owned private worktree materialization and completed-manifest recovery under the repository mutation fence",
      [
        [
          "assertFrozenTaskLaunchRepository",
          "node:fs/promises.realpath",
          "stat",
        ],
        [
          "assertTaskLaunchMaterializationReceipt",
          "node:fs/promises.readFile",
          "read",
        ],
        [
          "assertTaskLaunchMaterializationReceipt",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        [
          "acceptedTaskLaunchExecution.materialize",
          "node:fs/promises.mkdir",
          "write",
        ],
        [
          "acceptedTaskLaunchExecution.materialize",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
        [
          "acceptedTaskLaunchExecution.materialize",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/agents/preparation-ownership.ts",
      "repository-worktree",
      "Preparation resolves only server-owned repository identity under the physical fence",
      [
        [
          "claimAgentPreparation",
          "lib/agents/preparation-resource.ts#agentPreparationResourceId",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/agents/preparation-resource.ts",
      "repository-worktree",
      "Read-only canonical server-owned workspace identity, including missing suffixes; no directory creation or execution-host runtime access",
      [
        ["canonicalAncestor", "node:fs/promises.lstat", "stat"],
        ["canonicalAncestor", "node:fs/promises.realpath", "stat"],
        ["canonicalPreparationPath", "node:fs/promises.lstat", "stat"],
        ["canonicalPreparationPath", "node:fs/promises.realpath", "stat"],
        ["agentPreparationResourceId", "node:fs/promises.realpath", "stat"],
      ],
    ),
    ...classified(
      "lib/tasks/launch-first-dispatch.ts",
      "repository-worktree",
      "Physical identity derives only from the frozen accepted workspace before the dispatch transaction",
      [
        [
          "commitTaskAgentLaunchFirstDispatch",
          "lib/agents/preparation-resource.ts#agentPreparationResourceId",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/agents/preparation-workspace.ts",
      "manager-flow-state",
      "Create the operator-configured manager runtime root before its first plain workspace preparation lock",
      [["ensurePreparationRuntimeRoot", "node:fs/promises.mkdir", "write"]],
    ),
    ...classified(
      "lib/agents/preparation-workspace.ts",
      "repository-worktree",
      "Stable physical mutex outside disposable operational trees",
      [
        ["acquirePreparationWorkspace", "node:fs/promises.mkdir", "write"],
        [
          "acquirePreparationWorkspace",
          "lib/agents/preparation-resource.ts#canonicalPreparationPath",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/agents/retry-allocation.ts",
      "repository-worktree",
      "Intent-fenced allocation checks only server-owned execution worktrees",
      [
        ["allocateAgentRetryWorktree", "node:fs/promises.lstat", "stat"],
        ["allocateAgentRetryWorktree", "node:fs/promises.realpath", "stat"],
      ],
    ),
    ...classified(
      "lib/agents/retry.ts",
      "repository-worktree",
      "Retry intent cleanup preserves and verifies owned repository resources before lease release",
      [
        ["disposeLegacyLocalRetryResource", "node:fs/promises.mkdir", "write"],
        ["disposeLegacyLocalRetryResource", "node:fs/promises.lstat", "stat"],
        ["disposeLegacyLocalRetryResource", "node:fs/promises.realpath", "stat"],
      ],
    ),
    ...classified(
      "lib/packages/attach.ts",
      "repository-worktree",
      "Attachment and upgrade verify the cached package tree and its member sources before consuming pinned definitions.",
      [
        [
          "verifyPackageBytes",
          "lib/project-dependencies/content-digest.ts#materialLayoutDigest",
          "wrapper",
        ],
        [
          "verifyCachedPackage",
          "lib/project-dependencies/content-digest.ts#materialLayoutDigest",
          "wrapper",
        ],
        [
          "verifyPackageMemberSource",
          "lib/project-dependencies/content-digest.ts#materialLayoutDigest",
          "wrapper",
        ],
        [
          "workerUpgradeAttachment",
          "lib/agents/package-contract.ts#readPackageAgentSources",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "scripts/generate-ask-human-json.ts",
      "build-tooling",
      "Explicit schema generation and validation access only repository-owned contract artifacts",
      [
        ["<module>", "node:fs/promises.readFile", "read"],
        ["<module>", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "scripts/generate-knowledge-tool-json.ts",
      "build-tooling",
      "Explicit schema generation and validation access only repository-owned contract artifacts",
      [
        ["<module>", "node:fs/promises.readFile", "read"],
        ["<module>", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "scripts/generate-task-qualification-json.ts",
      "build-tooling",
      "Generated MCP qualification schema is built and checked only by explicit tooling",
      [
        ["<module>", "node:fs/promises.readFile", "read"],
        ["<module>", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "lib/gc/operational-disposition.ts",
      "repository-worktree",
      "Lifecycle-claimed server-resolved disposal of operational repository resources",
      [
        ["exists", "node:fs/promises.lstat", "stat"],
        [
          "disposeOperationalRun",
          "lib/gc/plain-agent-directory-gc.ts#removeOwnedPlainAgentDirectory",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/gc/operational-evidence.ts",
      "repository-worktree",
      "Bounded source preservation into opaque evidence before destructive worktree cleanup",
      [
        ["preserveOperationalEvidence", "node:fs/promises.realpath", "stat"],
        ["preserveOperationalEvidence", "node:fs/promises.readlink", "read"],
        ["preserveOperationalEvidence", "node:fs.constants", "unresolved"],
        ["preserveOperationalEvidence", "node:fs/promises.open", "open"],
      ],
    ),
    ...classified(
      "../runtime/operational-integrity.ts",
      "repository-worktree",
      "Shared DB-free integrity scanner over server-resolved repository/worktree material; no host runtime paths",
      [
        ["createNodeOperationalIntegrityFs", "node:fs.constants", "unresolved"],
        [
          "createNodeOperationalIntegrityFs.lstat",
          "node:fs/promises.lstat",
          "stat",
        ],
        [
          "createNodeOperationalIntegrityFs.realpath",
          "node:fs/promises.realpath",
          "stat",
        ],
        [
          "createNodeOperationalIntegrityFs.readdir",
          "node:fs/promises.readdir",
          "list",
        ],
        [
          "createNodeOperationalIntegrityFs.readlink",
          "node:fs/promises.readlink",
          "read",
        ],
        [
          "createNodeOperationalIntegrityFs.openReadOnlyNoFollow",
          "node:fs/promises.open",
          "open",
        ],
        [
          "createNodeOperationalIntegrityGit.exec",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
      ],
    ),
    ...classified(
      "lib/agents/company-flow-workspace.ts",
      "repository-worktree",
      "Server-resolved company/run plain source and adapter directories use the existing shared materialization boundary; no supervisor-private paths or repository identity is supplied",
      [
        ["prepareCompanyFlowWorkspace", "node:fs/promises.mkdir", "write"],
        ["prepareCompanyFlowWorkspace", "node:fs/promises.readdir", "list"],
      ],
      {
        authority:
          "Exact retained company Flow capture, current assignment authority and active execution generation",
        lifetime:
          "Existing source baseline and leased materialization until bounded terminal disposition",
      },
    ),
    ...classified(
      "lib/agents/package-contract.ts",
      "repository-worktree",
      "Inert validation of package-owned agent sources before operational admission",
      [
        ["readPackageAgentSources", "node:fs/promises.readdir", "list"],
        ["readPackageAgentSources", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/packages/manifest.ts",
      "repository-worktree",
      "Package-root operational contract validation; no execution",
      [
        [
          "loadMaisterPackageManifest",
          "lib/agents/package-contract.ts#assertPackageOperationalContracts",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "scripts/validate-package-compatibility.ts",
      "build-tooling",
      "Release gate reads inert agent definitions from the candidate package",
      [
        [
          "validatePackageCompatibility",
          "lib/agents/package-contract.ts#readPackageAgentSources",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/git-conversation.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        [
          "executeGitConversation",
          "node:child_process.spawn",
          "spawn",
          "process.execPath",
        ],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/git-process.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        [
          "executeRepositoryGitBytes",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
        [
          "executeRepositoryGitBytes",
          "node:child_process.spawn",
          "spawn",
          "process.execPath",
        ],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/git-publication.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        ["prepareConfigCommit", "node:fs/promises.lstat", "stat"],
        ["prepareConfigCommit", "node:fs/promises.realpath", "stat"],
        ["prepareConfigCommit", "node:fs/promises.readFile", "read"],
        ["prepareConfigCommit", "node:fs/promises.chmod", "write"],
        ["prepareConfigCommit", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/policy.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        ["hookDigest", "node:fs/promises.open", "open"],
        ["readRepositoryHook", "node:fs/promises.realpath", "stat"],
        ["readRepositoryHook", "node:fs/promises.stat", "stat"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/projection.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        [
          "reviewPackageSources",
          "lib/project-dependencies/content-digest.ts#materialLayoutDigest",
          "wrapper",
        ],
        [
          "reviewPackageSources",
          "lib/project-dependencies/content-digest.ts#confinedPackageDirectory",
          "wrapper",
        ],
        ["reviewPackageSources", "node:fs/promises.stat", "stat"],
        [
          "reviewPackageSources",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/publication-state.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        ["observePartialPublication", "node:fs/promises.lstat", "stat"],
        ["observePartialPublication", "node:fs/promises.readFile", "read"],
        ["assertOperationPathsAbsent", "node:fs/promises.lstat", "stat"],

        ["unpublishedOperationCanClose", "node:fs/promises.lstat", "stat"],
        ["unpublishedOperationCanClose", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/index-reservation.ts",
      "repository-worktree",
      "Durable inode/digest proof for only the operation-owned caller index lock",
      [
        ["syncPath", "node:fs/promises.open", "open"],
        ["writeIndexReservationMarker", "node:fs/promises.writeFile", "write"],
        ["ownedMarker", "node:fs/promises.lstat", "stat"],
        ["ownedMarker", "node:fs/promises.readFile", "read"],
        ["verifyIndexReservation", "node:fs/promises.lstat", "stat"],
        ["verifyIndexReservation", "node:fs/promises.readFile", "read"],
        ["linkIndexReservation", "node:fs/promises.link", "write"],
        ["discardUnlinkedIndexMarker", "node:fs/promises.unlink", "remove"],
        ["retireIndexReservation", "node:fs/promises.unlink", "remove"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/repository-lock.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        ["commonGitDirectory", "node:fs/promises.realpath", "stat"],
        ["readOwner", "node:fs/promises.lstat", "stat"],
        ["readOwner", "node:fs/promises.readFile", "read"],
        ["assertOnlyOwnedMetadata", "node:fs/promises.readdir", "list"],
        ["writeOwner", "node:fs/promises.writeFile", "write"],
        ["writeOwner", "node:fs/promises.open", "open"],
        ["writeOwner", "node:fs/promises.rename", "write"],
        ["acquireRepositoryFence", "node:fs/promises.mkdir", "write"],
        ["acquireRepositoryFence", "node:fs/promises.open", "open"],
        ["acquireRepositoryFence", "node:fs/promises.realpath", "stat"],
        ["acquireRepositoryFence.release", "node:fs/promises.rm", "remove"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/repository-fence-claim.ts",
      "repository-worktree",
      "Permanent empty kernel mutex in the canonical common Git directory serializes owner adoption; no configuration or supervisor runtime data",
      [
        ["acquireRepositoryFenceClaim", "node:fs/promises.lstat", "stat"],
        ["acquireRepositoryFenceClaim", "node:fs/promises.open", "open"],
        ["acquireRepositoryFenceClaim", "node:sqlite.DatabaseSync", "sqlite"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/review-files.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        ["canonicalCandidate", "node:fs/promises.realpath", "stat"],
        ["configReviewRoot", "node:fs/promises.realpath", "stat"],
        ["configReviewRoot", "node:fs/promises.mkdir", "write"],
        ["configReviewRoot", "node:fs/promises.lstat", "stat"],
        ["syncPrivateFile", "node:fs/promises.chmod", "write"],
        ["syncPrivateFile", "node:fs/promises.open", "open"],
        ["writeConfigReviewFiles", "node:fs/promises.mkdir", "write"],
        ["writeConfigReviewFiles", "node:fs/promises.realpath", "stat"],
        ["writeConfigReviewFiles", "node:fs/promises.open", "open"],
        ["writeConfigReviewFiles", "lib/atomic.ts#atomicWriteJson", "wrapper"],
        ["writeConfigReviewFiles", "lib/atomic.ts#atomicWriteText", "wrapper"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/cleanup.ts",
      "repository-worktree",
      "Operation-owned configuration staging, retained on unexpected content; no supervisor runtime data",
      [
        ["removeReviewedFiles", "node:fs/promises.lstat", "stat"],
        ["removeReviewedFiles", "node:fs/promises.realpath", "stat"],
        ["removeReviewedFiles", "node:fs/promises.readdir", "list"],
        ["removeReviewedFiles", "node:fs/promises.readFile", "read"],
        ["removeReviewedFiles", "node:fs/promises.unlink", "remove"],
        ["removeReviewedFiles", "node:fs/promises.rmdir", "remove"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/push.ts",
      "repository-worktree",
      "Reviewed exact-SHA push and host-owned hook files; independent of supervisor runtime data",
      [
        [
          "previewConfigurationPush",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
        ["previewConfigurationPush", "node:fs/promises.chmod", "write"],
        ["previewConfigurationPush", "node:fs/promises.open", "open"],
        ["privatePushFiles", "node:fs/promises.realpath", "stat"],
        ["privatePushFiles", "node:fs/promises.lstat", "stat"],
        ["privatePushFiles", "node:fs/promises.readdir", "list"],
        ["privatePushFiles", "node:fs/promises.readFile", "read"],
        ["cleanupPush", "node:fs/promises.unlink", "remove"],
        ["cleanupPush", "node:fs/promises.rmdir", "remove"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/push-gate.ts",
      "repository-worktree",
      "Operation-owned pre-push hook preserving original hook policy and Git argv/stdin",
      [
        ["writeReviewedPushGate", "node:fs/promises.mkdir", "write"],
        ["writeReviewedPushGate", "node:fs/promises.writeFile", "write"],
        ["writeReviewedPushGate", "node:fs/promises.chmod", "write"],
        ["writeReviewedPushGate", "node:fs/promises.open", "open"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/service.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        [
          "verifyReviewedPackages",
          "lib/project-config-persistence/projection.ts#reviewPackageSources",
          "wrapper",
        ],
        [
          "previewProjectConfiguration",
          "lib/project-config-persistence/status.ts#statusForObservation",
          "wrapper",
        ],
        ["verifyPrivateBytes", "node:fs/promises.realpath", "stat"],
        ["verifyPrivateBytes", "node:fs/promises.lstat", "stat"],
        ["verifyPrivateBytes", "node:fs/promises.readFile", "read"],
        ["assertRegisteredRepository", "node:fs/promises.realpath", "stat"],
      ],
    ),
    ...classified(
      "lib/project-dependencies/content-digest.ts",
      "repository-worktree",
      "Resolve selected package directories and inspect file bytes, executable modes and symlink targets in the reviewed source tree.",
      [
        ["confinedPackageDirectory", "node:fs/promises.realpath", "stat"],
        ["materialLayoutDigest", "node:fs/promises.realpath", "stat"],
        ["walk", "node:fs/promises.realpath", "stat"],
        ["walk", "node:fs/promises.lstat", "stat"],
        ["matches", "node:fs/promises.lstat", "stat"],
        ["matches", "node:fs/promises.readdir", "list"],
        ["matches", "node:fs/promises.readlink", "read"],
        ["matches", "node:fs/promises.readFile", "read"],
        ["walk", "node:fs/promises.readdir", "list"],
        ["walk", "node:fs/promises.readlink", "read"],
        ["walk", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/flows.ts",
      "manager-flow-state",
      "Flow installation hashes the selected local source. Existing callers retain the path-generic content digest export.",
      [
        [
          "installRevision",
          "lib/project-dependencies/content-digest.ts#materialLayoutDigest",
          "wrapper",
        ],
        [
          "installRevision",
          "lib/project-dependencies/material.ts#snapshotLocalMaterial",
          "wrapper",
        ],
        [
          "<module>",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "unresolved",
        ],
        [
          "installRevision",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        [
          "hashMaterial",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        [
          "installRevision",
          "lib/project-dependencies/material.ts#publishMaterial",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/packages/attach.ts",
      "repository-worktree",
      "Validate candidate links before member attachment and reconcile the selected workspace after the approved mutation.",
      [
        [
          "verifyPackageBytes",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        [
          "verifyPackageMemberSource",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        [
          "verifyCachedPackage",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        [
          "wireMembers",
          "lib/project-dependencies/flow-links.ts#validateProjectFlowLink",
          "unresolved",
        ],
      ],
    ),
    ...classified(
      "app/api/projects/[slug]/packages/route.ts",
      "repository-worktree",
      "Attach the selected installed revision in this project's registered checkout.",
      [["POST", "lib/packages/attach.ts#attachPackage", "wrapper"]],
    ),
    ...classified(
      "app/api/projects/[slug]/packages/[attachmentId]/upgrade/route.ts",
      "repository-worktree",
      "Upgrade the selected attachment in the registered project checkout.",
      [["POST", "lib/packages/attach.ts#upgradeAttachment", "wrapper"]],
    ),
    ...classified(
      "app/api/studio/local-packages/[id]/cut-version/route.ts",
      "repository-worktree",
      "Adopt the verified Studio cut in the selected project after the operator confirms the change.",
      [
        ["POST", "lib/packages/attach.ts#attachPackage", "wrapper"],
        ["POST", "lib/packages/attach.ts#upgradeAttachment", "wrapper"],
      ],
    ),
    ...classified(
      "lib/project-dependencies/executor.ts",
      "repository-worktree",
      "Worker supplies the managed Flow-link validator to installation, then reconciles committed selections on this project.",
      [
        [
          "stagePackageMembers",
          "lib/packages/attach.ts#preparePackageMembers",
          "wrapper",
        ],
        [
          "executeDependency",
          "lib/project-dependencies/flow-links.ts#validateProjectFlowLink",
          "unresolved",
        ],
      ],
    ),
    ...classified(
      "lib/project-dependencies/operator.ts",
      "repository-worktree",
      "The operator installation paths validate candidate links and reconcile committed project attachments in their workspace.",
      [
        [
          "installOperatorFlow",
          "lib/project-dependencies/flow-links.ts#validateProjectFlowLink",
          "unresolved",
        ],
      ],
    ),
    ...classified(
      "lib/project-dependencies/flow-links.ts",
      "repository-worktree",
      "Publish the Flow symlink named by a committed project operation and remove a retired link only after checking its recorded repository scope and managed target.",
      [
        ["managedDirectory", "node:fs/promises.lstat", "stat"],
        ["validateProjectFlowLink", "node:fs/promises.lstat", "stat"],
        ["validateProjectFlowLink", "node:fs/promises.readlink", "read"],
        ["applyLink", "node:fs/promises.lstat", "stat"],
        ["applyLink", "node:fs/promises.readlink", "read"],
        ["applyLink", "node:fs/promises.unlink", "remove"],
        ["applyLink", "lib/flows.ts#ensureSymlink", "wrapper"],
      ],
    ),
    ...classified(
      "lib/project-dependencies/material.ts",
      "repository-worktree",
      "Publish immutable package, Flow and capability material from a verified source through a sibling staging directory under the installation cache.",
      [
        [
          "publishMaterial",
          "lib/project-dependencies/content-digest.ts#materialLayoutDigest",
          "wrapper",
        ],
        ["snapshotLocalMaterial", "node:fs/promises.mkdtemp", "write"],
        ["snapshotLocalMaterial", "node:fs/promises.realpath", "stat"],
        ["snapshotLocalMaterial", "node:fs/promises.cp", "write"],
        ["snapshotLocalMaterial", "node:fs/promises.rm", "remove"],
        [
          "publishMaterial",
          "lib/project-dependencies/content-digest.ts#containsSourceMaterial",
          "wrapper",
        ],
        ["sealMaterial", "node:fs/promises.writeFile", "write"],
        ["sealMaterial", "node:fs/promises.rename", "write"],
        ["sealMaterial", "node:fs/promises.rm", "remove"],
        ["publishMaterial", "node:fs/promises.readFile", "read"],
        ["publishMaterial", "node:fs/promises.lstat", "stat"],
        ["publishMaterial", "node:fs/promises.mkdir", "write"],
        ["publishMaterial", "node:fs/promises.mkdtemp", "write"],
        ["publishMaterial", "node:fs/promises.cp", "write"],
        ["publishMaterial", "node:fs/promises.rename", "write"],
        ["publishMaterial", "node:fs/promises.rm", "remove"],
      ],
    ),
    ...classified(
      "lib/project-dependencies/setup-identity.ts",
      "repository-worktree",
      "Match historical receipts to their recorded physical setup directory and script.",
      [
        ["isNewPublication", "node:fs/promises.readFile", "read"],
        ["identifyHistoricalSetups", "node:fs/promises.realpath", "stat"],
        ["identifyHistoricalSetups", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/project-dependencies/stage-setup.ts",
      "repository-worktree",
      "Trusted dependency setup operates only on the staged immutable material selected by the current worker generation.",
      [
        [
          "settle",
          "lib/project-dependencies/setup.ts#runMaterialSetup",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/project-dependencies/setup.ts",
      "repository-worktree",
      "Read the installed material's setup script, dispatch the gated child in its directory and publish its completion marker.",
      [
        [
          "runMaterialSetup",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        ["runMaterialSetup", "node:fs/promises.realpath", "stat"],
        ["runMaterialSetup", "node:fs/promises.readFile", "read"],
        ["runMaterialSetup", "node:child_process.spawn", "spawn", "bash"],
        ["runMaterialSetup", "node:fs/promises.writeFile", "write"],
        ["runMaterialSetup", "node:fs/promises.rename", "write"],
      ],
    ),
    ...classified(
      "lib/registration-directory.ts",
      "repository-worktree",
      "Exclusive registration-directory creation and compensation using the recorded directory identity.",
      [
        ["createRegistrationDirectory", "node:fs/promises.mkdir", "write"],
        ["createRegistrationDirectory", "node:fs/promises.lstat", "stat"],
        ["cleanRegistrationDirectory", "node:fs/promises.lstat", "stat"],
        ["cleanRegistrationDirectory", "node:fs/promises.rm", "remove"],
      ],
    ),
    ...classified(
      "lib/project-config-persistence/status.ts",
      "repository-worktree",
      "Reviewed configuration persistence: repository policy, private staging and Git process ownership; no supervisor runtime data",
      [
        [
          "statusForObservation",
          "lib/project-config-persistence/projection.ts#reviewPackageSources",
          "wrapper",
        ],
        ["exists", "node:fs/promises.lstat", "stat"],
        ["inspectRepository", "node:fs/promises.realpath", "stat"],
        ["inspectRepository", "node:fs/promises.lstat", "stat"],
        ["inspectRepository", "node:fs/promises.readFile", "read"],
      ],
    ),

    ...classified(
      "lib/execution-host/runtime-object-response.ts",
      "manager-response-spool",
      "D5 bounded HTTP response verification in manager-owned anonymous temporary files; no host locator or caller-selected path",
      [
        ["release", "node:fs/promises.rm", "remove"],
        ["verifyAdmittedResponse", "node:fs/promises.mkdtemp", "write"],
        ["verifyAdmittedResponse", "node:fs/promises.open", "open"],
        ["verifyAdmittedResponse", "node:fs/promises.unlink", "remove"],
        ["verifyAdmittedResponse", "node:fs/promises.rm", "remove"],
      ],
    ),
    ...classified(
      "lib/execution-host/runtime-object-multi-range.ts",
      "manager-response-spool",
      "ADR-245 bounded multi-window whole/range verification in manager-owned anonymous temporary files; no host locator or caller-selected path",
      [
        ["tryUnlinkSpool", "node:fs/promises.unlink", "remove"],
        ["createVerifiedSpoolStream", "node:fs/promises.open", "open"],
      ],
    ),
    ...classified(
      "app/(app)/projects/[slug]/packages/[flowRefId]/page.tsx",
      "manager-flow-state",
      "pages rendering installed package content through the confined package-content readers",
      [
        [
          "FlowPackageViewerPage",
          "lib/flows/package-content.ts#listInstalledPackageFiles",
          "wrapper",
        ],
        [
          "FlowPackageViewerPage",
          "lib/flows/package-content.ts#readInstalledPackageFile",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "app/(app)/studio/packages/[ref]/agents/[stem]/page.tsx",
      "manager-flow-state",
      "pages rendering installed package content through the confined package-content readers",
      [
        [
          "StudioAgentDetailPage",
          "lib/flows/package-content.ts#readInstalledPackageFile",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "app/(app)/studio/packages/[ref]/skills/[...path]/page.tsx",
      "manager-flow-state",
      "pages rendering installed package content through the confined package-content readers",
      [
        [
          "StudioSkillDetailPage",
          "lib/flows/package-content.ts#listInstalledPackageFiles",
          "wrapper",
        ],
        [
          "StudioSkillDetailPage",
          "lib/flows/package-content.ts#readInstalledPackageFile",
          "wrapper",
        ],
        [
          "StudioSkillDetailPage",
          "lib/flows/package-content.ts#readInstalledPackageImage",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "app/(app)/studio/packages/[ref]/subagents/[stem]/page.tsx",
      "manager-flow-state",
      "pages rendering installed package content through the confined package-content readers",
      [
        [
          "StudioSubagentDetailPage",
          "lib/flows/package-content.ts#listInstalledPackageFiles",
          "wrapper",
        ],
        [
          "StudioSubagentDetailPage",
          "lib/flows/package-content.ts#readInstalledPackageFile",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "app/api/admin/agents/[agentId]/route.ts",
      "repository-worktree",
      "agent definition re-sync from the package checkout",
      [["GET", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "app/api/projects/route.ts",
      "repository-worktree",
      "project registration reads maister.yaml from the operator-supplied checkout path",
      [
        ["pathExists", "node:fs/promises.stat", "stat"],
        [
          "POST",
          "lib/registration-directory.ts#cleanRegistrationDirectory",
          "wrapper",
        ],
        [
          "register",
          "lib/registration-directory.ts#createRegistrationDirectory",
          "wrapper",
        ],
        [
          "register",
          "lib/registration-directory.ts#cleanRegistrationDirectory",
          "wrapper",
        ],
        ["register", "lib/config.ts#loadProjectConfig", "wrapper"],
        ["register", "lib/repo-source.ts#gitInit", "wrapper"],
      ],
    ),
    ...classified(
      "lib/agents/dirty-watchdog.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["fileExists", "node:fs/promises.stat", "stat"],
        ["<object>.materialize", "lib/atomic.ts#atomicWriteText", "wrapper"],
      ],
    ),
    ...classified(
      "lib/agents/effective.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["readInstalledAgentDefinition", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "../runtime/facade-launch.ts",
      "repository-worktree",
      "Resolve the installed MCP facade within the current tier's deployment. Web uses this only for the co-located launcher.",
      [["resolveFacadeLaunch", "node:fs.existsSync", "stat"]],
    ),
    ...classified(
      "lib/agents/finalization/context-and-evidence.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["pathIsDirectory", "node:fs/promises.stat", "stat"]],
    ),
    ...classified(
      "lib/agents/flow-binding.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["resolveFlowBoundAgent", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "lib/agents/session-prompt-assembly.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["assemblePromptAndCapabilities", "node:fs/promises.mkdir", "write"]],
    ),
    ...classified(
      "lib/agents/session-workspace-prep.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["prepareLocalWorkspaceCheckout", "node:fs/promises.mkdir", "write"],
        ["prepareLocalWorkspaceCheckout", "node:fs/promises.lstat", "stat"],
      ],
    ),
    ...classified(
      "lib/agents/profile-mcp.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["packageSkillMaterializationRoots", "node:fs/promises.stat", "stat"]],
    ),
    ...classified(
      "lib/agents/prompt-builder.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        [
          "applyAgentMemoryForLaunch",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/agents/materialization-lock.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["assertSafeDirectory", "node:fs/promises.lstat", "stat"],
        ["assertSafeMutexFiles", "node:fs/promises.lstat", "stat"],
        ["tryAcquireMaterializationLock", "node:sqlite.DatabaseSync", "sqlite"],
      ],
    ),
    ...classified(
      "lib/agents/materialization-manifest.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["readIndex", "node:fs/promises.readFile", "read"],
        ["assertNoSymlinkComponents", "node:fs/promises.lstat", "stat"],
        ["resolveSafeMaterializationCwd", "node:fs/promises.realpath", "stat"],
        ["withLock", "node:fs/promises.mkdir", "write"],
        ["readRunRecord", "node:fs/promises.readFile", "read"],
        ["assertSafeOwnedTarget", "node:fs/promises.lstat", "stat"],
        ["releaseAgentMaterialization", "node:fs/promises.rm", "remove"],
        ["listAgentMaterializationRunIds", "node:fs/promises.readdir", "list"],
        [
          "materializeWithAgentLease",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
        ["recordIntent", "lib/atomic.ts#atomicWriteJson", "wrapper"],
        [
          "releaseAgentMaterialization",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/agents/memory-store.ts",
      "manager-flow-state",
      "per-attachment agent memory under .maister/<slug>/agents (ADR-152)",
      [
        ["readAgentMemoryRaw", "node:fs/promises.stat", "stat"],
        ["readAgentMemoryRaw", "node:fs/promises.readFile", "read"],
        ["clearAgentMemoryCas", "node:fs/promises.unlink", "remove"],
        ["writeAgentMemory", "node:fs/promises.stat", "stat"],
        ["writeAgentMemory", "lib/atomic.ts#atomicWriteText", "wrapper"],
      ],
    ),
    ...classified(
      "lib/agents/registry.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["listAgentFileStems", "node:fs/promises.readdir", "list"],
        ["registerPackageAgents", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/atomic.ts",
      "manager-flow-state",
      "tmp+rename writer for manager-owned JSON/text; every caller decides the location and is inventoried",
      [
        ["atomicWriteText", "node:fs/promises.mkdir", "write"],
        ["atomicWriteText", "node:fs/promises.writeFile", "write"],
        ["atomicWriteText", "node:fs/promises.rename", "write"],
        ["atomicWriteText", "node:fs/promises.unlink", "remove"],
        ["atomicWriteBuffer", "node:fs/promises.mkdir", "write"],
        ["atomicWriteBuffer", "node:fs/promises.open", "open"],
        ["atomicWriteBuffer", "node:fs/promises.rename", "write"],
        ["atomicWriteBuffer", "node:fs/promises.unlink", "remove"],
      ],
    ),
    ...classified(
      "lib/auto-promotion/readers.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["showFileAtRef", "node:child_process.execFile", "spawn", "git"]],
    ),
    ...classified(
      "lib/capabilities/adapter-home.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["pathExists", "node:fs/promises.lstat", "stat"],
        ["findOwnedAdapterHome", "node:fs/promises.lstat", "stat"],
        ["<object>.materialize", "node:fs/promises.mkdir", "write"],
        ["<object>.materialize", "node:fs/promises.lstat", "stat"],
        ["<object>.materialize", "node:fs/promises.realpath", "stat"],
        ["<object>.materialize", "node:fs/promises.readdir", "list"],
        ["<object>.materialize", "node:fs/promises.rm", "remove"],
        ["listDir", "node:fs/promises.readdir", "list"],
        ["materializeAdapterCapabilities", "node:fs/promises.mkdtemp", "write"],
        ["materializeAdapterCapabilities", "node:fs/promises.readFile", "read"],
        ["materializeAdapterCapabilities", "node:fs/promises.rm", "remove"],
        ["projectAdapterSkills", "node:fs/promises.mkdir", "write"],
        [
          "projectAdapterSkills",
          "../runtime/package-skill-tree.ts#projectPackageSkillTree",
          "wrapper",
        ],
        ["projectSelectedAdapterSkills", "node:fs/promises.mkdir", "write"],
        [
          "projectSelectedAdapterSkills",
          "../runtime/package-skill-tree.ts#projectPackageSkillTree",
          "wrapper",
        ],
        [
          "verifyProjectedSkills",
          "../runtime/package-skill-tree.ts#packageSkillTreeDigest",
          "wrapper",
        ],
        ["composeCodexHome", "node:fs/promises.rm", "remove"],
        ["composeCodexHome", "node:fs/promises.symlink", "write"],
        ["composeCodexHome", "node:fs/promises.mkdir", "write"],
        ["copyBundleSkills", "node:fs/promises.mkdir", "write"],
        ["copyBundleSkills", "node:fs/promises.rm", "remove"],
        ["copyBundleSkills", "node:fs/promises.cp", "write"],
        ["copySelectedSkills", "node:fs/promises.rm", "remove"],
        ["copySelectedSkills", "node:fs/promises.mkdir", "write"],
        ["copySelectedSkills", "node:fs/promises.cp", "write"],
        [
          "copySelectedSkills",
          "../runtime/package-skill-tree.ts#packageSkillTreeDigest",
          "wrapper",
        ],
        ["copyBundleAgents", "node:fs/promises.mkdir", "write"],
        ["copyBundleAgents", "node:fs/promises.cp", "write"],
        ["materializeFlowAuthoringSkill", "node:fs/promises.mkdtemp", "write"],
        ["materializeFlowAuthoringSkill", "node:fs/promises.mkdir", "write"],
        ["materializeFlowAuthoringSkill", "node:fs/promises.rm", "remove"],
        ["<object>.materialize", "lib/atomic.ts#atomicWriteText", "wrapper"],
        [
          "materializeFlowAuthoringSkill",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/capabilities/package-skills.ts",
      "repository-worktree",
      "copy installed package skills into a lease-owned directory inside the session workspace",
      [
        ["entryStat", "node:fs/promises.lstat", "stat"],
        ["skillEntries", "node:fs/promises.readdir", "list"],
        ["workspacePackageSkillsPrompt", "node:fs/promises.readdir", "list"],
        ["<object>.materialize", "node:fs/promises.mkdir", "write"],
        ["materializeWorkspacePackageSkills", "node:fs/promises.cp", "write"],
        [
          "materializeCapturedWorkspacePackageSkills",
          "node:fs/promises.mkdir",
          "write",
        ],
        [
          "materializeCapturedWorkspacePackageSkills",
          "node:fs/promises.cp",
          "write",
        ],
        ["<object>.filter", "node:fs/promises.lstat", "stat"],
      ],
    ),
    ...classified(
      "lib/capabilities/cleanup.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["cleanupNodeMaterialization", "node:fs/promises.rm", "unresolved"]],
    ),
    ...classified(
      "lib/capabilities/import.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        [
          "prepareCapabilityRevision",
          "lib/project-dependencies/content-digest.ts#materialLayoutDigest",
          "wrapper",
        ],
        [
          "prepareCapabilityRevision",
          "lib/project-dependencies/material.ts#snapshotLocalMaterial",
          "wrapper",
        ],
        [
          "prepareCapabilityRevision",
          "lib/project-dependencies/material.ts#publishMaterial",
          "wrapper",
        ],
        [
          "runCapabilityRevisionSetup",
          "lib/project-dependencies/setup.ts#runMaterialSetup",
          "wrapper",
        ],
        ["pathExists", "node:fs/promises.stat", "stat"],
        [
          "hash",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        ["gitClone", "node:child_process.execFile", "spawn", "git"],
        ["gitRevParseHead", "node:child_process.execFile", "spawn", "git"],
        ["prepareCapabilityRevision", "node:fs/promises.mkdtemp", "write"],
        ["prepareCapabilityRevision", "node:fs/promises.rm", "remove"],
      ],
    ),
    ...classified(
      "lib/capabilities/materialize-bundle.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["pathExists", "node:fs/promises.stat", "stat"],

        ["copyBundleArtifactsToWorktree", "node:fs/promises.cp", "write"],
        ["skipWorktree", "node:child_process.execFile", "spawn", "git"],
        ["writeAiFactoryConfigOverride", "node:fs/promises.readFile", "read"],
        ["writeAiFactoryConfigOverride", "node:fs/promises.mkdir", "write"],
        ["ensureWorktreeGitignore", "node:fs/promises.lstat", "stat"],
        ["ensureWorktreeGitignore", "node:fs/promises.readFile", "read"],
        [
          "writeAiFactoryConfigOverride",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "ensureWorktreeGitignore",
          "lib/atomic.ts#atomicWriteBuffer",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/capabilities/materialize.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["fileExists", "node:fs/promises.stat", "stat"],
        [
          "ensureWorktreeGitExclude",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
        ["ensureWorktreeGitExclude", "node:fs/promises.readFile", "read"],
        ["ensureWorktreeGitExclude", "node:fs/promises.mkdir", "write"],
        ["ensureWorktreeGitExclude", "node:fs/promises.appendFile", "write"],
        ["<object>.materialize", "node:fs/promises.mkdir", "write"],
        ["<object>.materialize", "lib/atomic.ts#atomicWriteText", "wrapper"],
      ],
    ),
    ...classified(
      "lib/capabilities/settings-ownership.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["pathExists", "node:fs/promises.lstat", "stat"],
        ["readSettingsOwnerAtCwd", "node:fs/promises.readFile", "read"],
        [
          "readCapabilitySettingsOperationAtCwd",
          "node:fs/promises.readFile",
          "read",
        ],
        [
          "clearCapabilitySettingsLifecycleAtCwd",
          "node:fs/promises.rm",
          "remove",
        ],
        [
          "recoverInterruptedCapabilitySettingsAtCwd",
          "node:fs/promises.rm",
          "remove",
        ],
        [
          "recoverInterruptedCapabilitySettingsAtCwd",
          "node:fs/promises.readFile",
          "read",
        ],
        [
          "reclaimOwnedCapabilitySettingsAtCwd",
          "node:fs/promises.readFile",
          "read",
        ],
        [
          "reclaimOwnedCapabilitySettingsAtCwd",
          "node:fs/promises.rm",
          "remove",
        ],
        ["<object>.materialize", "node:fs/promises.mkdir", "write"],
        ["<object>.materialize", "node:fs/promises.readFile", "read"],
        ["reclaimAgentL2Settings", "node:fs/promises.rm", "remove"],
        [
          "writeCapabilitySettingsOperationAtCwd",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "recoverInterruptedCapabilitySettingsAtCwd",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "reclaimOwnedCapabilitySettingsAtCwd",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        ["<object>.materialize", "lib/atomic.ts#atomicWriteText", "wrapper"],
      ],
    ),
    ...classified(
      "lib/catalog/seed-from-revision.ts",
      "manager-flow-state",
      "manager-owned package manifests, BOM and result-export schema reads through the config/package loaders",
      [
        [
          "readForkBundle",
          "lib/flows/package-authoring.ts#readAuthoredFlowPackageDirectory",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/config.ts",
      "manager-flow-state",
      "maister.yaml / flow.yaml / package manifests and the system flow cache under ~/.maister and .maister/<slug>/flows",
      [
        ["loadProjectConfig", "node:fs/promises.readFile", "read"],
        ["readFlowManifest", "node:fs/promises.readFile", "read"],
        ["readFlowSchemaDocument", "node:fs/promises.realpath", "stat"],
        ["readFlowSchemaDocument", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/context-mounts/terminal.ts",
      "manager-flow-state",
      "read-only sibling-repo context mounts materialized under the run dir (ADR-157)",
      [
        ["checkContextMountDirt", "node:fs/promises.lstat", "stat"],
        ["releaseOperationalContextMounts", "node:fs/promises.lstat", "stat"],
      ],
    ),
    ...classified(
      "lib/context-mounts/operational-lock.ts",
      "manager-flow-state",
      "Manager-owned per-run operational materialization mutex under runtimeRoot/.maister; never host-private session bytes",
      [["withOperationalContextLock", "node:fs/promises.mkdir", "write"]],
    ),
    ...classified(
      "lib/context-mounts/service.ts",
      "repository-worktree",
      "Presence check on immutable server-resolved sibling repository checkout descriptors before operational materialization",
      [
        [
          "materializeOperationalContextMounts",
          "node:fs/promises.lstat",
          "stat",
        ],
      ],
    ),
    ...classified(
      "lib/db/check-migrations.ts",
      "migration-tooling",
      "Drizzle migration ledger and journal files under web/lib/db; read by the operator migration CLI and verified (never applied) at boot",
      [
        ["readJournalTags", "node:fs.readFileSync", "read"],
        ["readMainMigrationJournal", "node:fs.readFileSync", "read"],
        ["migrationHash", "node:fs.readFileSync", "read"],
        ["findPendingBrainMigrations", "node:fs.existsSync", "stat"],
      ],
      {
        authority:
          "operator CLI: pnpm db:migrate / db:check (and the boot-time ledger check, which only reads)",
        lifetime:
          "for as long as the Drizzle journal is the migration source of truth",
      },
    ),
    ...classified(
      "lib/db/m43-cutover-migration-root.ts",
      "migration-tooling",
      "Drizzle migration ledger and journal files under web/lib/db; read by the operator migration CLI and verified (never applied) at boot",
      [
        ["createFilteredMigrationRoot", "node:fs/promises.readFile", "read"],
        ["createFilteredMigrationRoot", "node:fs/promises.mkdtemp", "write"],
        ["createFilteredMigrationRoot", "node:fs/promises.mkdir", "write"],
        ["createFilteredMigrationRoot", "node:fs/promises.copyFile", "write"],
        ["createFilteredMigrationRoot", "node:fs/promises.writeFile", "write"],
        ["createFilteredMigrationRoot", "node:fs/promises.rm", "remove"],
      ],
      {
        authority:
          "operator CLI: pnpm db:migrate / db:check (and the boot-time ledger check, which only reads)",
        lifetime:
          "for as long as the Drizzle journal is the migration source of truth",
      },
    ),
    ...classified(
      "lib/db/migrate.ts",
      "migration-tooling",
      "Drizzle migration ledger and journal files under web/lib/db; read by the operator migration CLI and verified (never applied) at boot",
      [
        ["main", "node:fs/promises.rm", "remove"],
        ["applyExecutionAbStage", "node:fs/promises.rm", "remove"],
        ["applyMainLineage", "node:fs/promises.rm", "remove"],
      ],
      {
        authority:
          "operator CLI: pnpm db:migrate / db:check (and the boot-time ledger check, which only reads)",
        lifetime:
          "for as long as the Drizzle journal is the migration source of truth",
      },
    ),
    ...classified(
      "lib/evaluations/evidence/store.ts",
      "manager-evidence",
      "manager-owned Evaluation Lab evidence store under MAISTER_EVALUATION_EVIDENCE_ROOT",
      [
        ["readEvidenceBlob", "node:fs/promises.open", "open"],
        ["writeEvidenceBlob", "lib/atomic.ts#atomicWriteBuffer", "wrapper"],
      ],
    ),
    ...classified(
      "lib/evaluations/method.ts",
      "manager-evidence",
      "manager-owned Evaluation Lab evidence store under MAISTER_EVALUATION_EVIDENCE_ROOT",
      [["loadEvaluationMethod", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "lib/evaluations/preflight-loaders.ts",
      "manager-evidence",
      "manager-owned Evaluation Lab evidence store under MAISTER_EVALUATION_EVIDENCE_ROOT",
      [
        [
          "buildFlowContractProjection",
          "lib/config.ts#readAndValidateFormSchemaDoc",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/execution-host/adoption.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["pathIsDirectory", "node:fs/promises.stat", "stat"]],
    ),
    ...classified(
      "lib/execution-host/events/lifecycle-projector.ts",
      "migration-tooling",
      "Read the shipped migration SQL for the once-only PostgreSQL lifecycle repair after Web writer cutover.",
      [["reconcileSkippedSessionCrashes", "node:fs/promises.readFile", "read"]],
      {
        authority:
          "operator CLI: pnpm db:migrate and the elected Web worker after old writers drain",
        lifetime: "One durable post-cutover backfill per database",
      },
    ),
    ...classified(
      "lib/execution-host/workspace-input-capture.ts",
      "manager-flow-state",
      "Capture files from the manager's pinned package copy for bounded publication to the workspace owner.",
      [
        ["collect", "node:fs/promises.realpath", "stat"],
        ["collect", "node:fs/promises.stat", "stat"],
        ["collect", "node:fs/promises.readdir", "list"],
        ["collect", "node:fs/promises.readFile", "read"],
        ["captureWorkspaceFlowAssets", "node:fs/promises.realpath", "stat"],
        ["collectRoot", "node:fs/promises.lstat", "stat"],
        ["captureWorkspaceBundles", "node:fs/promises.realpath", "stat"],
        ["captureAddressedSelectedSkills", "node:fs/promises.realpath", "stat"],
        ["collectPackageMember", "node:fs/promises.realpath", "stat"],
      ],
    ),
    ...classified(
      "lib/execution-host/project-setup-authority.ts",
      "manager-flow-state",
      "Verify and seal the reviewed capability in the manager package cache for execution by its assigned host.",
      [
        ["setupCandidate", "lib/execution-host/workspace-input-capture.ts#captureWorkspaceFlowAssets", "wrapper"],
      ],
    ),
    ...classified(
      "lib/services/runs/flow-launch-workspace.ts",
      "manager-flow-state",
      "Read the retained revision installation resolved by admission for bounded workspace input capture.",
      [
        [
          "materializeFlowWorkspaceAndCaptureInputs",
          "lib/execution-host/workspace-input-capture.ts#captureWorkspaceFlowAssets",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/execution-host/capability-profile.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["readCapabilityFile", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "lib/flows.ts",
      "manager-flow-state",
      "maister.yaml / flow.yaml / package manifests and the system flow cache under ~/.maister and .maister/<slug>/flows",
      [
        [
          "runRevisionSetup",
          "lib/project-dependencies/setup.ts#runMaterialSetup",
          "wrapper",
        ],
        ["pathExists", "node:fs/promises.stat", "stat"],
        ["readSchemaDirectoryFiles", "node:fs/promises.lstat", "stat"],
        ["visit", "node:fs/promises.readdir", "list"],
        ["visit", "node:fs/promises.readFile", "read"],
        ["repairPackageRootSchemaCache", "node:fs/promises.rm", "remove"],
        ["repairPackageRootSchemaCache", "node:fs/promises.mkdir", "write"],
        ["repairPackageRootSchemaCache", "node:fs/promises.writeFile", "write"],
        [
          "materializeSharedPackageRootSchemas",
          "node:fs/promises.mkdir",
          "write",
        ],
        [
          "materializeSharedPackageRootSchemas",
          "node:fs/promises.writeFile",
          "write",
        ],
        ["gitClone", "node:child_process.execFile", "spawn", "git"],
        ["ensureSymlink", "node:fs/promises.mkdir", "write"],
        ["ensureSymlink", "node:fs/promises.lstat", "stat"],
        ["ensureSymlink", "node:fs/promises.symlink", "write"],
        ["ensureSymlink", "node:fs/promises.readlink", "read"],
        ["ensureSymlink", "node:fs/promises.rename", "write"],
        ["ensureSymlink", "node:fs/promises.rm", "remove"],
        ["gitRevParseHead", "node:child_process.execFile", "spawn", "git"],
        ["isLocalDirectorySource", "node:fs/promises.stat", "stat"],
        ["installRevision", "node:fs/promises.mkdtemp", "write"],
        ["installRevision", "node:fs/promises.rm", "remove"],
        [
          "validatePackageRootSchemaReferences",
          "lib/config.ts#readAndValidateFormSchemaDoc",
          "wrapper",
        ],
        [
          "validatePackageRootSchemaReferences",
          "lib/config.ts#readHitlFormSchemaDoc",
          "wrapper",
        ],
        [
          "loadManifestOrThrow",
          "lib/config.ts#loadRetainedFlowManifest",
          "wrapper",
        ],
        [
          "installAuthoredFlowPackageBridge",
          "lib/flows/package-authoring.ts#readAuthoredFlowPackageDirectory",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/flows/authored-bridge.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["bridgePublishedAuthoredFlow", "node:fs/promises.mkdtemp", "write"],
        ["bridgePublishedAuthoredFlow", "node:fs/promises.rm", "remove"],
        [
          "bridgePublishedAuthoredFlow",
          "lib/flows/package-authoring.ts#writeAuthoredFlowPackageDirectory",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/flows/graph/action-completion.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        [
          "persistLocalActionCompletion",
          "lib/flows/graph/cli-output-path.ts#readCliOutputFile",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/flows/graph/artifact-content.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["readBounded", "node:fs/promises.open", "open"],
        ["readRetainedArtifactFile", "node:fs/promises.realpath", "stat"],
        ["readRetainedArtifactFile", "node:fs/promises.lstat", "stat"],
        ["readRetainedArtifactFile", "node:fs/promises.open", "open"],
        ["readRetainedArtifactFile", "node:fs.constants", "unresolved"],
        ["resolveFile", "node:fs/promises.realpath", "stat"],
        ["resolveFile", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/runs/rework-claim-produces.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: confined worktree output.produces staging into .maister/<slug>/runs/<runId> on ADR-228 complete_node return",
      [
        ["resolveConfinedExistingFile", "node:fs/promises.lstat", "stat"],
        ["resolveConfinedExistingFile", "node:fs/promises.realpath", "stat"],
        ["resolveConfinedExistingFile", "node:fs/promises.stat", "stat"],
        ["assertConfinedWriteDestination", "node:fs/promises.realpath", "stat"],
        ["assertConfinedWriteDestination", "node:fs/promises.lstat", "stat"],
        ["captureReworkProducedFiles", "node:fs/promises.mkdir", "write"],
        ["captureReworkProducedFiles", "node:fs/promises.readFile", "read"],
        [
          "captureReworkProducedFiles",
          "lib/atomic.ts#atomicWriteBuffer",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/flows/graph/consensus/runtime.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["readConsensusHumanDecision", "node:fs/promises.readFile", "read"],
        ["consumeConsensusHumanDecision", "node:fs/promises.unlink", "remove"],
        ["createConsensusHitl", "node:fs/promises.unlink", "remove"],
        ["createConsensusHitl", "lib/atomic.ts#atomicWriteJson", "wrapper"],
      ],
    ),
    ...classified(
      "lib/flows/graph/gates-exec.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        [
          "legacyMutationEvidence",
          "lib/flows/graph/mutation-check.ts#readNodeStartHead",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/flows/graph/mutation-check.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["touchedPaths", "node:child_process.execFile", "spawn", "git"],
        ["captureNodeStartHead", "node:fs/promises.access", "stat"],
        ["readNodeStartHead", "node:fs/promises.readFile", "read"],
        ["captureNodeStartHead", "lib/atomic.ts#atomicWriteJson", "wrapper"],
      ],
    ),
    ...classified(
      "lib/flows/graph/cli-output-path.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["readCliOutputFile", "node:fs/promises.stat", "stat"],
        ["readCliOutputFile", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/flows/graph/node-output.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        [
          "<module>",
          "lib/flows/graph/cli-output-path.ts#readCliOutputFile",
          "unresolved",
        ],
        [
          "validateNodeStructuredOutput",
          "lib/flows/graph/cli-output-path.ts#readCliOutputFile",
          "wrapper",
        ],
        [
          "validateNodeStructuredOutput",
          "lib/config.ts#resolveOutputResultSchemaWithIdentity",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/flows/graph/run-context.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        [
          "isRunContextWriteSafe",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
        ["writeRunContext", "lib/atomic.ts#atomicWriteJson", "wrapper"],
      ],
    ),
    ...classified(
      "lib/flows/graph/runner/attempt-lifecycle.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        [
          "syncAttemptBaselineAndStartHead",
          "lib/flows/graph/mutation-check.ts#captureNodeStartHead",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/flows/graph/runner/post-action-artifacts.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [["captureFileDeclaredArtifact", "node:fs/promises.stat", "stat"]],
    ),
    ...classified(
      "lib/flows/graph/runner/hitl.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["tryReadInputArtifact", "node:fs/promises.readFile", "read"],
        ["runReviewHuman", "node:fs/promises.unlink", "remove"],
        ["writeNeedsInputAndPersistHitl", "node:fs/promises.unlink", "remove"],
        [
          "writeNeedsInputAndPersistHitl",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
        ["runFormCollect", "lib/config.ts#readHitlFormSchemaDoc", "wrapper"],
      ],
    ),
    ...classified(
      "lib/flows/graph/workspace-checkpoint.ts",
      "repository-worktree",
      "Snapshot the registered worktree with a temporary copy of its Git index, and compare canonical Git directories before recording a Scratch checkpoint.",
      [
        ["captureWorkspaceTree", "node:fs/promises.mkdtemp", "write"],
        ["captureWorkspaceTree", "node:fs/promises.stat", "stat"],
        ["captureWorkspaceTree", "node:fs/promises.copyFile", "write"],
        ["captureWorkspaceTree", "node:fs/promises.utimes", "write"],
        ["captureWorkspaceTree", "node:fs/promises.rm", "remove"],
        ["gitCommon", "node:fs/promises.realpath", "stat"],
      ],
    ),
    ...classified(
      "lib/flows/lifecycle.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["removeRevision", "node:fs/promises.rm", "remove"],
        ["scanRevisionAgents", "node:fs/promises.readdir", "list"],
        ["scanRevisionAgents", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/flows/package-authoring.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        [
          "readAuthoredFlowPackageDirectory",
          "node:fs/promises.readFile",
          "read",
        ],
        [
          "writeAuthoredFlowPackageDirectory",
          "node:fs/promises.access",
          "stat",
        ],
        ["writeAuthoredFlowPackageDirectory", "node:fs/promises.rm", "remove"],
        [
          "writeAuthoredFlowPackageDirectory",
          "node:fs/promises.mkdir",
          "write",
        ],
        [
          "writeAuthoredFlowPackageDirectory",
          "node:fs/promises.writeFile",
          "write",
        ],
        [
          "writeAuthoredFlowPackageDirectory",
          "node:fs/promises.rename",
          "write",
        ],
        ["walk", "node:fs/promises.readdir", "list"],
        ["walk", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/flows/package-content.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["walk", "node:fs/promises.readdir", "list"],
        ["listInstalledPackageFiles", "node:fs/promises.stat", "stat"],
        ["listInstalledPackageFiles", "node:fs/promises.readFile", "read"],
        ["resolveConfinedFile", "node:fs/promises.realpath", "stat"],
        ["resolveConfinedFile", "node:fs/promises.stat", "stat"],
        ["readInstalledPackageFile", "node:fs/promises.readFile", "read"],
        ["readInstalledPackageImage", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/flows/requirements-check.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        [
          "checkFlowRequirements",
          "node:child_process.execFile",
          "spawn",
          "bash",
        ],
      ],
    ),
    ...classified(
      "lib/flows/result-profiles.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        [
          "resolveProfileDoc",
          "lib/config.ts#readFormSchemaDocWithBytes",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/flows/runner-cli.ts",
      "manager-flow-state",
      "flow-engine state the manager owns: installed package content, authored packages, run inputs/outputs under .maister/<slug>/runs",
      [
        ["execDetachedGroup", "node:child_process.spawn", "spawn", "bash"],
        ["runCliStep", "node:fs/promises.mkdir", "write"],
      ],
    ),
    ...classified(
      "lib/gc/agent-materialization-gc.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        [
          "discoverAgentMaterializationCandidateRoots",
          "node:fs/promises.readdir",
          "list",
        ],
      ],
    ),
    ...classified(
      "lib/gc/context-mount-gc.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["readMarker", "node:fs/promises.readFile", "read"],
        ["listMountCandidates", "node:fs/promises.readdir", "list"],
        ["runContextMountGcSweep", "node:fs/promises.realpath", "stat"],
        ["runContextMountGcSweep", "node:fs/promises.rm", "remove"],
        ["isRegisteredWorktree", "node:fs/promises.realpath", "stat"],
        ["recordAttemptFailure", "lib/atomic.ts#atomicWriteJson", "wrapper"],
      ],
    ),
    ...classified(
      "lib/gc/ephemeral-agent-gc.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["runEphemeralAgentGcSweep", "node:fs/promises.readdir", "list"]],
    ),
    ...classified(
      "lib/gc/plain-agent-directory-gc.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["removeOwnedPlainAgentDirectory", "node:fs/promises.realpath", "stat"],
        ["removeOwnedPlainAgentDirectory", "node:fs/promises.lstat", "stat"],
        ["removeOwnedPlainAgentDirectory", "node:fs/promises.rm", "remove"],
      ],
    ),
    ...classified(
      "lib/gc/revision-gc.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["runRevisionGcSweep", "node:fs/promises.rm", "unresolved"]],
    ),
    ...classified(
      "lib/gc/workspace-gc.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["defaultWorktreeExists", "node:fs/promises.access", "stat"]],
    ),
    ...classified(
      "lib/gc/workspace-reconciler.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["listCandidates", "node:fs/promises.realpath", "stat"],
        ["listCandidates", "node:fs/promises.readdir", "list"],
        ["listCandidates", "node:fs/promises.lstat", "stat"],
        ["listMissingWorkspaceCandidates", "node:fs/promises.realpath", "stat"],
        ["listMissingWorkspaceCandidates", "node:fs/promises.lstat", "stat"],
        ["loadTrustedProject", "node:fs/promises.realpath", "stat"],
        [
          "runWorkspaceReconciliationSweep",
          "node:fs/promises.realpath",
          "stat",
        ],
      ],
    ),
    ...classified(
      "lib/instance-config.ts",
      "manager-flow-state",
      "maister.yaml / flow.yaml / package manifests and the system flow cache under ~/.maister and .maister/<slug>/flows",
      [["probeTool", "node:child_process.execFile", "spawn", null]],
    ),
    ...classified(
      "lib/local-packages/bom.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["localPackageSource", "node:fs/promises.readFile", "read"],
        [
          "localPackageSource",
          "lib/flows/package-content.ts#listInstalledPackageFiles",
          "wrapper",
        ],
        [
          "localPackageSource.readFile",
          "lib/flows/package-content.ts#readInstalledPackageFile",
          "wrapper",
        ],
        [
          "localPackageSource.loadFlow",
          "lib/flows/package-content.ts#resolveConfinedFlowYaml",
          "wrapper",
        ],
        [
          "localPackageSource.loadFlow",
          "lib/config.ts#loadFlowManifest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/local-packages/create-flow-operation.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["writeCreationJournal", "node:fs/promises.mkdir", "write"],
        ["readCreationJournal", "node:fs/promises.readFile", "read"],
        ["removeCreationJournal", "node:fs/promises.rm", "remove"],
        ["writeCreationJournal", "lib/atomic.ts#atomicWriteText", "wrapper"],
      ],
    ),
    ...classified(
      "lib/local-packages/divergence.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["loadInstallDir", "node:fs/promises.stat", "stat"],
        [
          "computeUpstreamDivergence",
          "lib/local-packages/git.ts#gitDiffNoIndex",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/local-packages/fork.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["loadInstallSource", "node:fs/promises.stat", "stat"],
        ["loadSourceElement", "node:fs/promises.stat", "stat"],
        ["copyElementInto", "node:fs/promises.mkdir", "write"],
        ["copyElementInto", "node:fs/promises.cp", "write"],
        [
          "forkPackageToLocal",
          "lib/local-packages/git.ts#gitInitWithCommit",
          "wrapper",
        ],
        [
          "loadSourceElement",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        [
          "copyElementInto",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/local-packages/git.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["git", "node:child_process.execFile", "spawn", "git"],
        [
          "ensureLocalPackageGitExclude",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
        ["ensureLocalPackageGitExclude", "node:fs/promises.readFile", "read"],
        ["ensureLocalPackageGitExclude", "node:fs/promises.mkdir", "write"],
        ["ensureLocalPackageGitExclude", "node:fs/promises.writeFile", "write"],
        ["gitHeadSha", "node:child_process.execFile", "spawn", "git"],
        [
          "gitRemoteDefaultBranch",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
        ["gitMergeFile", "node:child_process.execFile", "spawn", "git"],
        ["gitDiffNoIndex", "node:child_process.execFile", "spawn", "git"],
      ],
    ),
    ...classified(
      "lib/local-packages/import.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["commitImport", "node:fs/promises.mkdir", "write"],
        [
          "planImport",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        [
          "commitImport",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        ["commitImport", "lib/atomic.ts#atomicWriteBuffer", "wrapper"],
      ],
    ),
    ...classified(
      "lib/local-packages/paths.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["resolveWithinWorkingDir", "node:fs/promises.realpath", "stat"]],
    ),
    ...classified(
      "lib/local-packages/service.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["listLocalPackageRootEntries", "node:fs/promises.readdir", "list"],
        ["claimLocalPackageWorkingDir", "node:fs/promises.mkdir", "write"],
        ["removeOwnedLocalPackageWorkingDir", "node:fs/promises.rm", "remove"],
        ["claimInitialCreationStagingDir", "node:fs/promises.mkdir", "write"],
        ["scaffoldWorkingDir", "node:fs/promises.mkdir", "write"],
        ["readTextIfPresent", "node:fs/promises.readFile", "read"],
        ["pathExists", "node:fs/promises.lstat", "stat"],
        ["materializeInitialFlow", "node:fs/promises.mkdir", "write"],
        ["materializeInitialFlow", "node:fs/promises.rename", "write"],
        ["materializeAdditionalFlow", "node:fs/promises.mkdir", "write"],
        ["compensateFailedInitialCreation", "node:fs/promises.rm", "remove"],
        [
          "compensateUnjournaledInitialCreation",
          "node:fs/promises.rm",
          "remove",
        ],
        ["compensateFailedAdditionalFlow", "node:fs/promises.rm", "remove"],
        ["cleanCopyExcludingGit", "node:fs/promises.mkdir", "write"],
        ["cleanCopyExcludingGit", "node:fs/promises.cp", "write"],
        ["<object>.filter", "node:fs/promises.lstat", "stat"],
        ["exportWorkingDir", "node:fs/promises.mkdtemp", "write"],
        ["deleteLockedLocalPackage", "node:fs/promises.rm", "remove"],
        ["walk", "node:fs/promises.readdir", "list"],
        ["readFileContent", "node:fs/promises.readFile", "read"],
        ["writeWorkingDirFile", "node:fs/promises.mkdir", "write"],
        ["registerFlowElementInManifest", "node:fs/promises.readFile", "read"],
        ["deleteWorkingDirFile", "node:fs/promises.rm", "remove"],
        ["readWorkingDirArtifactFiles", "node:fs/promises.readFile", "read"],
        ["scaffoldWorkingDir", "lib/atomic.ts#atomicWriteText", "wrapper"],
        [
          "materializeInitialFlow",
          "lib/local-packages/git.ts#gitHeadSha",
          "wrapper",
        ],
        ["materializeInitialFlow", "lib/atomic.ts#atomicWriteText", "wrapper"],
        [
          "materializeInitialFlow",
          "lib/local-packages/git.ts#gitInitWithCommit",
          "wrapper",
        ],
        [
          "materializeAdditionalFlow",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "compensateFailedAdditionalFlow",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "createLocalPackage",
          "lib/local-packages/git.ts#gitInitWithCommit",
          "wrapper",
        ],
        [
          "ensureDefaultLocalPackage",
          "lib/local-packages/git.ts#gitInitWithCommit",
          "wrapper",
        ],
        [
          "readFileContent",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        [
          "writeWorkingDirFile",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        ["writeWorkingDirFile", "lib/atomic.ts#atomicWriteText", "wrapper"],
        [
          "registerFlowElementInManifest",
          "lib/config.ts#loadFlowManifest",
          "wrapper",
        ],
        [
          "registerFlowElementInManifest",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "deleteWorkingDirFile",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        [
          "readWorkingDirArtifactFiles",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
        [
          "discardWorkingDir",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/local-packages/sync-merge.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["walkFiles", "node:fs/promises.readdir", "list"],
        ["readIfExists", "node:fs/promises.readFile", "read"],
        ["assertDir", "node:fs/promises.stat", "stat"],
        ["mergeTrees", "node:fs/promises.rm", "remove"],
        ["mergeTrees", "node:fs/promises.mkdir", "write"],
        ["mergeTrees", "node:fs/promises.writeFile", "write"],
        ["mergeTrees", "node:fs/promises.mkdtemp", "write"],
        ["mergeTrees", "lib/local-packages/git.ts#gitMergeFile", "wrapper"],
      ],
    ),
    ...classified(
      "lib/local-packages/sync.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["resolveSync", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "lib/local-packages/versions.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["cutLocalPackageVersion", "node:fs/promises.rm", "remove"],
        [
          "applyPackageVersionChoices",
          "lib/packages/attach.ts#changeLaunchPackage",
          "wrapper",
        ],
        [
          "revertPackageVersionChoices",
          "lib/packages/attach.ts#changeLaunchPackage",
          "wrapper",
        ],
        [
          "cutLocalPackageVersion",
          "lib/local-packages/git.ts#gitHeadSha",
          "wrapper",
        ],
        [
          "detectAvailablePackageVersions",
          "lib/local-packages/git.ts#gitHeadSha",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/packages/attach.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        [
          "installPackageRevision",
          "lib/project-dependencies/material.ts#publishMaterial",
          "wrapper",
        ],
        ["pathExists", "node:fs/promises.stat", "stat"],
        ["collectInventory", "node:fs/promises.readdir", "list"],
        [
          "hashMaterial",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        [
          "installPackageRevision",
          "lib/config.ts#loadRetainedFlowManifest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/packages/catalog.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        ["assertValidLocalPackageSourcePath", "node:fs/promises.stat", "stat"],
        ["isFile", "node:fs/promises.stat", "stat"],
        ["listPackageDirsWithManifest", "node:fs/promises.readdir", "list"],
        ["lsRemoteTags", "node:child_process.execFile", "spawn", "git"],
        ["scanDefaultBranchManifests", "node:fs/promises.mkdtemp", "write"],
        [
          "scanDefaultBranchManifests",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
        ["scanDefaultBranchManifests", "node:fs/promises.readdir", "list"],
        ["scanDefaultBranchManifests", "node:fs/promises.rm", "remove"],
        [
          "scanDefaultBranchManifests",
          "lib/packages/manifest.ts#loadMaisterPackageManifest",
          "wrapper",
        ],
        [
          "discoverLocalSourcePackages",
          "lib/packages/manifest.ts#loadMaisterPackageManifest",
          "wrapper",
        ],
        [
          "discoverLocalSourcePackages",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/packages/install.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        [
          "resolvePackageSource",
          "lib/project-dependencies/content-digest.ts#materialLayoutDigest",
          "wrapper",
        ],
        [
          "resolvePackageSource",
          "lib/project-dependencies/content-digest.ts#confinedPackageDirectory",
          "wrapper",
        ],
        [
          "snapshotPackageDirectory",
          "lib/project-dependencies/material.ts#snapshotLocalMaterial",
          "wrapper",
        ],
        ["snapshotPackageDirectory.cleanup", "node:fs/promises.rm", "remove"],
        ["resolvePackageSource", "node:fs/promises.stat", "stat"],
        ["resolvePackageSource", "node:fs/promises.mkdtemp", "write"],
        ["cleanup", "node:fs/promises.rm", "remove"],
        [
          "resolvePackageSource",
          "lib/packages/manifest.ts#loadMaisterPackageManifest",
          "wrapper",
        ],
        [
          "resolvePackageSource",
          "lib/project-dependencies/content-digest.ts#localDirectoryContentDigest",
          "wrapper",
        ],
        ["resolvePackageSource", "lib/flows.ts#gitClone", "wrapper"],
        ["resolvePackageSource", "lib/flows.ts#gitRevParseHead", "wrapper"],
        ["installPackage", "lib/config.ts#loadRetainedFlowManifest", "wrapper"],
      ],
    ),
    ...classified(
      "lib/packages/manifest.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["loadMaisterPackageManifest", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "lib/queries/package-bom.ts",
      "manager-flow-state",
      "manager-owned package manifests, BOM and result-export schema reads through the config/package loaders",
      [
        [
          "installedPackageSource.listFiles",
          "lib/flows/package-content.ts#listInstalledPackageFiles",
          "wrapper",
        ],
        [
          "installedPackageSource.readFile",
          "lib/flows/package-content.ts#readInstalledPackageFile",
          "wrapper",
        ],
        [
          "installedPackageSource.loadFlow",
          "lib/flows/package-content.ts#resolveConfinedFlowYaml",
          "wrapper",
        ],
        [
          "installedPackageSource.loadFlow",
          "lib/config.ts#loadRetainedFlowManifest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/queries/packages.ts",
      "manager-flow-state",
      "manager-owned package manifests, BOM and result-export schema reads through the config/package loaders",
      [
        [
          "assessPackageCompatibility",
          "lib/config.ts#loadRetainedFlowManifest",
          "wrapper",
        ],
        [
          "getStudioPackageFlowGraphs",
          "lib/flows/package-content.ts#resolveConfinedFlowYaml",
          "wrapper",
        ],
        [
          "getStudioPackageFlowGraphs",
          "lib/config.ts#loadRetainedFlowManifest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/runs/promote/pull-request.ts",
      "repository-worktree",
      "Inspect the recorded Run worktree's merge base before preparing the promoted change.",
      [
        [
          "promotePullRequestSideEffect",
          "lib/worktree/branches.ts#inspectDeliveryBase",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/runs/sync-target.ts",
      "repository-worktree",
      "Inspect the recorded candidate and target branches before synchronizing the Run checkout.",
      [
        [
          "syncRunTarget",
          "lib/worktree/branches.ts#inspectDeliveryBase",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/repo-source.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        [
          "resolveProjectSource",
          "lib/registration-directory.ts#createRegistrationDirectory",
          "wrapper",
        ],
        [
          "resolveProjectSource",
          "lib/registration-directory.ts#cleanRegistrationDirectory",
          "wrapper",
        ],
        ["assertGitAvailable", "node:child_process.execFile", "spawn", "git"],
        ["runGhAuthToken", "node:child_process.execFile", "spawn", "gh"],
        ["cloneRepo", "node:fs/promises.mkdtemp", "write"],
        ["cloneRepo", "node:fs/promises.writeFile", "write"],
        ["cloneRepo", "node:child_process.execFile", "spawn", "git"],
        ["cloneRepo", "node:fs/promises.rm", "remove"],
        ["readRemoteOrigin", "node:child_process.execFile", "spawn", "git"],
        ["isGitRepo", "node:child_process.execFile", "spawn", "git"],
        ["gitInit", "node:child_process.execFile", "spawn", "git"],
        ["pathExists", "node:fs/promises.stat", "stat"],
        ["resolveProjectSource", "node:fs/promises.mkdir", "write"],
      ],
    ),
    ...classified(
      "lib/run-results/flow-export.ts",
      "manager-flow-state",
      "manager-owned package manifests, BOM and result-export schema reads through the config/package loaders",
      [
        [
          "resolveFlowExportContract",
          "lib/config.ts#readFormSchemaDocWithBytes",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/runs/hook-trip.ts",
      "manager-flow-state",
      "needs-input.json and run-input artifacts the runner reads, under the web's MAISTER_RUNTIME_ROOT/.maister/<slug>/runs",
      [
        ["publishHookTrip", "node:fs/promises.unlink", "remove"],
        ["publishHookTrip", "lib/atomic.ts#atomicWriteJson", "wrapper"],
      ],
    ),
    ...classified(
      "lib/runs/keepalive-sweeper.ts",
      "manager-flow-state",
      "needs-input.json and run-input artifacts the runner reads, under the web's MAISTER_RUNTIME_ROOT/.maister/<slug>/runs",
      [
        ["actBudgetEscalate", "node:fs/promises.unlink", "remove"],
        ["actBudgetEscalate", "lib/atomic.ts#atomicWriteJson", "wrapper"],
      ],
    ),
    ...classified(
      "lib/runs/node-interrupt.ts",
      "manager-flow-state",
      "needs-input.json and run-input artifacts the runner reads, under the web's MAISTER_RUNTIME_ROOT/.maister/<slug>/runs",
      [
        ["escalateNodeInterrupt", "node:fs/promises.unlink", "remove"],
        ["escalateNodeInterrupt", "lib/atomic.ts#atomicWriteJson", "wrapper"],
      ],
    ),
    ...classified(
      "lib/runs/node-restart-checkpoint.ts",
      "repository-worktree",
      "Compare the physical Git root to the retained run worktree before previewing or restoring a failed node checkpoint.",
      [["inspectWorktree", "node:fs/promises.realpath", "stat"]],
    ),
    ...classified(
      "../runtime/pull-request.ts",
      "repository-worktree",
      "Provider CLI writes shared by execution-host Flow publication and the human Git panel",
      [["CliPrAdapter.exec", "node:child_process.execFile", "spawn", null]],
    ),
    ...classified(
      "../runtime/pull-request-state.ts",
      "repository-worktree",
      "Query the approved provider repository by identity without reading the selected host workspace.",
      [
        ["githubPrState", "node:child_process.execFile", "spawn", "gh"],
        ["gitlabPrState", "node:child_process.execFile", "spawn", "glab"],
      ],
    ),
    ...classified(
      "lib/scheduler/handlers/command.ts",
      "manager-flow-state",
      "scheduler console command jobs (fixed host tools with validated arguments)",
      [["consolePing", "node:child_process.execFile", "spawn", "ping"]],
    ),
    ...classified(
      "lib/scheduler/handlers/pr-state-scan.ts",
      "repository-worktree",
      "callers of worktree/PR wrappers — Stage C repository cut",
      [["runPrStateScanJob", "lib/repo-source.ts#readRemoteOrigin", "wrapper"]],
    ),
    ...classified(
      "lib/scheduler/handlers/repo-delivery-pr-history.ts",
      "repository-worktree",
      "PR history read through the provider CLIs (gh/glab) — Stage C delivery boundary",
      [
        ["readGitHubPullRequest", "node:child_process.execFile", "spawn", "gh"],
        [
          "readGitLabMergeRequest",
          "node:child_process.execFile",
          "spawn",
          "glab",
        ],
      ],
    ),
    ...classified(
      "lib/scratch-runs/branch-history.ts",
      "repository-worktree",
      "Validate selected file paths against the restored child worktree, stage authorized history in its materialization directory and verify uploads before use.",
      [
        ["assertScratchBranchFiles", "node:fs/promises.realpath", "stat"],
        ["assertScratchBranchFiles", "node:fs/promises.stat", "stat"],
        ["materializeScratchBranchContext", "lib/atomic.ts#atomicWriteBuffer", "wrapper"],
        ["materializeScratchBranchContext", "lib/atomic.ts#atomicWriteText", "wrapper"],
        ["readStagedBranchUploads", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "lib/scratch-runs/branch-publish.ts",
      "repository-worktree",
      "Branch history upload re-publication reads verified files staged in the restored local worktree.",
      [
        ["publishScratchBranchHistory", "lib/scratch-runs/branch-history.ts#readStagedBranchUploads", "wrapper"],
      ],
    ),
    ...classified(
      "lib/scratch-runs/project-launch-local.ts",
      "repository-worktree",
      "A checkpoint branch launches in a new local Git worktree and consumes verified files staged in that worktree.",
      [
        ["launchLocalScratchAndStartSession", "lib/scratch-runs/branch-history.ts#assertScratchBranchFiles", "wrapper"],
      ],
    ),
    ...classified(
      "lib/scratch-runs/turn-checkpoint.ts",
      "repository-worktree",
      "Prompt admission supplies the retained local Git worktree and its recorded project repository after verifying Scratch workspace provenance.",
      [
        ["recordScratchTurnCheckpoint", "lib/flows/graph/workspace-checkpoint.ts#captureScratchCheckpoint", "wrapper"],
      ],
    ),
    ...classified(
      "lib/scratch-runs/local-package-materialization.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [
        [
          "cleanupLocalPackageAssistantMaterialization",
          "node:fs/promises.rm",
          "remove",
        ],
      ],
    ),
    ...classified(
      "lib/services/gate-chat-turn-completion.ts",
      "repository-worktree",
      "gate-chat L3 sense-and-restore of the run worktree — Stage C repository cut",
      [
        ["git", "node:child_process.execFile", "spawn", "git"],
        ["senseAndRestore", "node:fs/promises.rm", "remove"],
      ],
    ),
    ...classified(
      "lib/services/gate-chat.ts",
      "repository-worktree",
      "gate-chat L3 sense-and-restore of the run worktree — Stage C repository cut",
      [["ensureLocalGateChatBaseline", "node:child_process.execFile", "spawn", "git"]],
    ),
    ...classified(
      "lib/services/hitl/plan-review.ts",
      "manager-flow-state",
      "form/HITL input artifacts (input-<step>.json) written for the runner under the web's runtime root",
      [
        [
          "reconcilePlanReviewDecisionHandoffs",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
        [
          "handlePlanReviewDecisionResponse",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
        [
          "handlePlanReviewParentResponse",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/services/hitl/form-human.ts",
      "manager-flow-state",
      "form/HITL input artifacts (input-<step>.json) written for the runner under the web's runtime root",
      [["handleFormHumanResponse", "lib/atomic.ts#atomicWriteJson", "wrapper"]],
    ),
    ...classified(
      "lib/services/runs/flow-launch-workspace.ts",
      "manager-flow-state",
      "form/HITL input artifacts (input-<step>.json) written for the runner under the web's runtime root",
      [
        ["writeEvaluationFormInputs", "node:fs/promises.mkdir", "write"],
        [
          "writeEvaluationFormInputs",
          "lib/config.ts#readAndValidateFormSchemaDoc",
          "wrapper",
        ],
        [
          "writeEvaluationFormInputs",
          "lib/atomic.ts#atomicWriteJson",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/studio/flow-assistant/action-log.ts",
      "manager-flow-state",
      "Studio assistant action logs under the web's runtime root",
      [
        ["appendFlowAssistantActionLog", "node:fs/promises.mkdir", "write"],
        [
          "appendFlowAssistantActionLog",
          "node:fs/promises.appendFile",
          "write",
        ],
      ],
    ),
    ...classified(
      "lib/studio/flow-assistant/actions.ts",
      "manager-flow-state",
      "Studio assistant action logs under the web's runtime root",
      [
        [
          "validateActionPaths",
          "lib/local-packages/paths.ts#resolveWithinWorkingDir",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/studio/flow-detail.ts",
      "manager-flow-state",
      "Studio assistant action logs under the web's runtime root",
      [
        [
          "getStudioFlowDetail",
          "lib/flows/package-content.ts#readInstalledPackageFile",
          "wrapper",
        ],
        [
          "getStudioFlowDetail",
          "lib/config.ts#loadRetainedFlowManifest",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/workbench-lifecycle/deps.ts",
      "repository-worktree",
      "worktree, repository, package and capability materialization on the shared checkout — Stage C repository cut",
      [["worktreeExists", "node:fs/promises.access", "stat"]],
    ),
    // ADR-181 D14: "the worktree is usable" — a stat of the run's own
    // worktree path (from `workspaces.worktree_path`), never git state.
    ...classified(
      "lib/workbench-git/presence.ts",
      "repository-worktree",
      "worktree presence of a run's recorded worktree path — Stage C repository cut",
      [["worktreePresence", "node:fs/promises.stat", "stat"]],
    ),
    ...classified(
      "lib/workbench-git/facts.ts",
      "repository-worktree",
      "the git policy's facts stat the run's recorded worktree path — Stage C repository cut",
      [
        [
          "loadWorkbenchGitFacts",
          "lib/workbench-git/presence.ts#worktreePresence",
          "wrapper",
        ],
      ],
    ),
    // ADR-181 D11: the ONE PR provider resolution (Open PR and pull_request
    // promotion) reads the parent checkout's origin when no remote is recorded.
    ...classified(
      "lib/workbench-git/pull-request.ts",
      "repository-worktree",
      "the PR provider is resolved from the parent checkout's origin — Stage C delivery boundary",
      [
        [
          "pullRequestProvider",
          "lib/repo-source.ts#readRemoteOrigin",
          "wrapper",
        ],
      ],
    ),
    // ADR-181 C31: a reattach first asks whether its own worktree path is
    // occupied (by its own crashed attempt, or by anything else).
    ...classified(
      "lib/workbench-git/service.ts",
      "repository-worktree",
      "a reattach stats the run's recorded worktree path before re-creating it — Stage C repository cut",
      [
        [
          "adoptsOwnAttempt",
          "lib/workbench-git/presence.ts#worktreePresence",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/queries/portfolio.ts",
      "repository-worktree",
      "a page of workspace rows stats their recorded worktree paths — Stage C repository cut",
      [
        [
          "presenceForRows",
          "lib/workbench-git/presence.ts#worktreePresence",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/librarian/workspace.ts",
      "repository-worktree",
      "ADR-185: the manager creates the librarian conversation's empty working directory under the reserved `_librarian` runtime slug before adopting it — Stage C workspace cut",
      [["ensureLibrarianWorkspace", "node:fs/promises.mkdir", "write"]],
    ),
    ...classified(
      "lib/librarian/session-profile.ts",
      "repository-worktree",
      "ADR-185 D5 L2: adapter deny settings written into the librarian's private conversation directory before its session starts — Stage C workspace cut",
      [
        [
          "materializeLibrarianAdapterSettings",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "materializeLibrarianSummaryAdapterSettings",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/spaces/toolset.ts",
      "repository-worktree",
      "ADR-229: isolated empty working directory and L2 adapter deny settings for scoped Space Librarian turns under `_librarian` — Stage C workspace cut",
      [
        [
          "materializeSpaceLibrarianAdapterSettings",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        ["ensureSpaceLibrarianWorkspace", "node:fs/promises.mkdir", "write"],
      ],
    ),
    ...classified(
      "lib/queries/project-directory.ts",
      "repository-worktree",
      "ADR-186 project directory: a bounded, symlink-refusing read of the registered repository's README first paragraph — Stage C repository cut",
      [
        ["readReadmePurpose", "node:fs/promises.lstat", "stat"],
        ["readReadmePurpose", "node:fs/promises.open", "open"],
      ],
    ),
    ...classified(
      "lib/worktree-provenance.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        ["runGit", "node:child_process.execFile", "spawn", "git"],
        [
          "assertManagedFilesExcluded",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
        ["writeManagedHookAndTemplate", "node:fs/promises.chmod", "write"],
        ["ensureWorktreeProvenance", "node:fs/promises.readFile", "read"],
        [
          "readWorktreeProvenanceForPromotion",
          "node:fs/promises.access",
          "stat",
        ],
        ["readWorktreeProvenanceMetadata", "node:fs/promises.readFile", "read"],
        [
          "writeManagedHookAndTemplate",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "installWorktreeProvenance",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "ensureWorktreeProvenance",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "setWorktreeProvenanceNode",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
        [
          "clearWorktreeProvenanceNode",
          "lib/atomic.ts#atomicWriteText",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/brain/indexer.ts",
      "repository-worktree",
      "Resolve the local project source revision for a Brain indexing job.",
      [
        [
          "processGlobSourceIndexJob",
          "lib/worktree/branches.ts#inspectSourceCommit",
          "wrapper",
        ],
        [
          "processSourceIndexJob",
          "lib/worktree/branches.ts#inspectSourceCommit",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/brain/sources.ts",
      "repository-worktree",
      "Check whether a tracked local Brain file or directory exists at the reviewed commit.",
      [
        [
          "visit",
          "lib/worktree/branches.ts#verifyTrackedPathAbsent",
          "wrapper",
        ],
        [
          "readBrainSourceContent",
          "lib/worktree/branches.ts#verifyTrackedPathAbsent",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/worktree/git-exec.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        ["streamGitTruncatedTo", "node:child_process.spawn", "spawn", "git"],
        ["withTempIndexCopy", "node:fs/promises.mkdtemp", "write"],
        ["withTempIndexCopy", "node:fs/promises.copyFile", "write"],
        ["withTempIndexCopy", "node:fs/promises.rm", "remove"],
        [
          "withIntentToAddTempIndex",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
        ["pathExists", "node:fs/promises.access", "stat"],
      ],
    ),
    ...classified(
      "lib/worktree/branches.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        ["resolveBaseRef", "node:child_process.execFile", "spawn", "git"],
        ["resolveRefSha", "node:child_process.execFile", "spawn", "git"],
      ],
    ),
    ...classified(
      "lib/worktree/working-tree.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        ["hasGitEntry", "node:fs/promises.lstat", "stat"],
        ["strictStatus", "node:fs/promises.readdir", "list"],
        [
          "writeRescueRef",
          "lib/worktree/git-exec.ts#withTempIndexCopy",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/worktree/diff.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        [
          "diffRunWorkspace",
          "lib/worktree/git-exec.ts#streamGitTruncatedTo",
          "wrapper",
        ],
        [
          "diffRange",
          "lib/worktree/git-exec.ts#streamGitTruncatedTo",
          "wrapper",
        ],
        [
          "diffRangeBounded",
          "lib/worktree/git-exec.ts#streamGitTruncatedTo",
          "wrapper",
        ],
        [
          "logRangeBounded",
          "lib/worktree/git-exec.ts#streamGitTruncatedTo",
          "wrapper",
        ],
        [
          "diffWorkingTree",
          "lib/worktree/git-exec.ts#withIntentToAddTempIndex",
          "wrapper",
        ],
        [
          "diffWorkingTree",
          "lib/worktree/git-exec.ts#streamGitTruncatedTo",
          "wrapper",
        ],
        ["diffWorkingTree", "node:child_process.execFile", "spawn", "git"],
        [
          "diffWorkingTreeChangeStats",
          "lib/worktree/git-exec.ts#withIntentToAddTempIndex",
          "wrapper",
        ],
        [
          "diffWorkingTreeChangeStats",
          "node:child_process.execFile",
          "spawn",
          "git",
        ],
      ],
    ),
    ...classified(
      "lib/worktree/preview.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        ["verifyPreviewWorktreePath", "node:fs/promises.realpath", "stat"],
        [
          "readLocalWorktreeSnapshot",
          "lib/worktree/git-exec.ts#withTempIndexCopy",
          "wrapper",
        ],
        ["readLocalWorktreeSnapshot", "node:fs/promises.utimes", "write"],
        [
          "readLocalWorktreeSnapshot",
          "../runtime/git-preview-objects.ts#isolatedGitPreviewObjects",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/worktree/tree.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [["readBlob", "node:child_process.execFile", "spawn", "git"]],
    ),
    ...classified(
      "lib/worktree/lifecycle.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [["pruneWorktrees", "node:child_process.execFile", "spawn", "git"]],
    ),
    ...classified(
      "lib/worktree/remotes.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        ["pushBranch", "node:child_process.execFile", "spawn", "git"],
        ["fetchRemote", "node:child_process.execFile", "spawn", "git"],
        ["remoteBranchHead", "node:child_process.execFile", "spawn", "git"],
      ],
    ),
    ...classified(
      "lib/worktree/sync.ts",
      "repository-worktree",
      "git/worktree operations the manager keeps until the Stage C repository cut",
      [
        [
          "resolveActiveSyncState",
          "lib/worktree/git-exec.ts#pathExists",
          "wrapper",
        ],
        ["hasConflictMarkers", "node:child_process.execFile", "spawn", "git"],
      ],
    ),
    ...classified(
      "scripts/clean-next-artifacts.mjs",
      "build-tooling",
      "build/CI tooling over the checkout (.next artifacts, generated docs, image smoke); never runs inside the web process",
      [["<module>", "node:fs/promises.rm", "remove"]],
    ),
    ...classified(
      "scripts/export-authored-flow.ts",
      "manager-flow-state",
      "operator CLIs over manager-owned package artifacts (install/import/export/validate); never run inside the web process",
      [
        [
          "main",
          "lib/flows/package-authoring.ts#writeAuthoredFlowPackageDirectory",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "lib/db/canonical-sql.ts",
      "build-tooling",
      "Reads the committed canonical function/trigger SQL under lib/db/canonical for the drift test and generator; never runs inside the web process",
      [
        ["readCommittedCanonicalSql", "node:fs.readdirSync", "list"],
        ["readCommittedCanonicalSql", "node:fs.readFileSync", "read"],
      ],
    ),
    ...classified(
      "scripts/generate-canonical-sql.ts",
      "build-tooling",
      "build/CI tooling over the checkout (.next artifacts, generated docs, image smoke); never runs inside the web process",
      [
        ["main", "node:fs.rmSync", "remove"],
        ["main", "node:fs.mkdirSync", "write"],
        ["main", "node:fs.writeFileSync", "write"],
      ],
    ),
    ...classified(
      "scripts/generate-erd-dbml.ts",
      "build-tooling",
      "build/CI tooling over the checkout (.next artifacts, generated docs, image smoke); never runs inside the web process",
      [
        ["generate", "node:fs.writeFileSync", "write"],
        ["main", "node:fs.readFileSync", "read"],
        ["main", "node:fs.writeFileSync", "write"],
      ],
    ),
    ...classified(
      "scripts/import-flow-package-draft.ts",
      "manager-flow-state",
      "operator CLIs over manager-owned package artifacts (install/import/export/validate); never run inside the web process",
      [
        [
          "main",
          "lib/flows/package-authoring.ts#readAuthoredFlowPackageDirectory",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "scripts/import-legacy-execution-data-plane.ts",
      "operator-import",
      "Stage A history import: reads legacy run directories once, under operator authority, to publish them as host objects",
      [
        [
          "auditRunListing",
          "scripts/legacy-import/inventory.ts#walkRunDirectory",
          "wrapper",
        ],
        ["readFrozenSource", "node:fs/promises.readFile", "read"],
        [
          "runRowsCommand",
          "lib/execution-host/import-maintenance.ts#readOperatorImportManifest",
          "wrapper",
        ],
        [
          "runRowsCommand",
          "scripts/legacy-import/manifest-store.ts#readImportManifestRows",
          "wrapper",
        ],
        ["inventoryLegacyRuns", "node:fs/promises.mkdir", "write"],
        [
          "inventoryLegacyRuns",
          "scripts/legacy-import/inventory.ts#inventoryLegacyRun",
          "wrapper",
        ],
        [
          "inventoryLegacyRuns",
          "scripts/legacy-import/manifest-store.ts#openImportManifestStore",
          "wrapper",
        ],
        ["copyManifestItem", "node:fs/promises.stat", "stat"],
        ["copyManifestItem", "node:fs/promises.open", "open"],
        [
          "runCopyCommand",
          "lib/execution-host/import-maintenance.ts#readOperatorImportManifest",
          "wrapper",
        ],
        [
          "runAssociateCommand",
          "lib/execution-host/import-maintenance.ts#readOperatorImportManifest",
          "wrapper",
        ],
        ["digestFile", "node:fs/promises.stat", "stat"],
        ["digestFile", "node:fs.createReadStream", "read"],
        [
          "computeImportProof",
          "lib/execution-host/import-maintenance.ts#readOperatorImportManifest",
          "wrapper",
        ],
        [
          "computeImportProof",
          "scripts/legacy-import/manifest-store.ts#readImportManifestRows",
          "wrapper",
        ],
      ],
      {
        authority:
          "operator CLI: pnpm execution-data-plane:import-legacy, under maintenance with the web drained",
        lifetime:
          "until S4.8 revokes import authority after the guarded cutover",
      },
    ),
    ...classified(
      "scripts/legacy-import/inventory.ts",
      "operator-import",
      "Stage A history inventory: pages the frozen legacy run directory once to classify and fingerprint every source, no-follow",
      [
        ["walkRunDirectory", "node:fs/promises.readdir", "list"],
        ["walkRunDirectory", "node:fs/promises.lstat", "stat"],
        ["hashFile", "node:fs.createReadStream", "read"],
      ],
      {
        authority:
          "operator CLI: pnpm execution-data-plane:import-legacy inventory, under maintenance with the web drained",
        lifetime:
          "until S4.8 revokes import authority after the guarded cutover",
      },
    ),
    ...classified(
      "lib/execution-host/import-maintenance.ts",
      "operator-import",
      "Operator import transport: reads the frozen manifest read-only to derive the digest the host was enabled for; the bytes themselves travel over the maintenance socket, never a path",
      [
        ["readOperatorImportManifest", "node:fs.existsSync", "stat"],
        ["readOperatorImportManifest", "node:sqlite.DatabaseSync", "sqlite"],
      ],
      {
        authority:
          "operator CLI: pnpm execution-data-plane:import-legacy copy, under maintenance with the web drained",
        lifetime:
          "until S4.8 revokes import authority after the guarded cutover",
      },
    ),
    ...classified(
      "scripts/legacy-import/manifest-store.ts",
      "operator-import",
      "Host-private import manifest: a maintenance database beside the operator import authority, holding the only copy of the raw source map",
      [
        ["openImportManifestStore", "node:sqlite.DatabaseSync", "sqlite"],
        ["openImportManifestStore", "node:fs.chmodSync", "write"],
        ["readImportManifestRows", "node:sqlite.DatabaseSync", "sqlite"],
      ],
      {
        authority:
          "operator CLI: pnpm execution-data-plane:import-legacy inventory, under maintenance with the web drained",
        lifetime:
          "until S4.8 revokes import authority after the guarded cutover",
      },
    ),
    ...classified(
      "lib/spaces/release-adapters/native-package.ts",
      "repository-worktree",
      "The fenced release step uses native package attachment against the enrolled repository project",
      [
        [
          "adoptNativeRelease",
          "lib/packages/attach.ts#changeLaunchPackage",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "scripts/record-space-qualification.ts",
      "build-tooling",
      "The trusted qualification CLI reads its explicit report input outside the Web process",
      [["main", "node:fs/promises.readFile", "read"]],
    ),
    ...classified(
      "../runtime/supervisor-release-verification.mjs",
      "build-tooling",
      "Verify only the explicitly supplied signed release archive, detached checksum, and public verification key before installation.",
      [
        ["verifySupervisorArchive", "node:fs/promises.readFile", "read"],
        ["verifySupervisorArchive", "node:fs.createReadStream", "read"],
      ],
    ),
    ...classified(
      "next.config.mjs",
      "build-tooling",
      "Read the candidate revision and working tree status in the checkout when building Stage D qualification artifacts.",
      [["generateStageDBuildId", "node:child_process.execFileSync", "spawn", "git"]],
    ),
    ...classified(
      "scripts/dev.mjs",
      "build-tooling",
      "Launch the development server through the developer CLI outside the Web process.",
      [
        ["<module>", "node:child_process.spawn", "spawn", "process.execPath"],
      ],
    ),
    ...classified(
      "scripts/qualify-stage-d.ts",
      "build-tooling",
      "Collect evidence and signed release archives in the qualification directory; run only local fixture processes and read the candidate build.",
      [
        ["<module>", "node:child_process.execFileSync", "spawn", "git"],
        ["<module>", "node:fs/promises.mkdir", "write"],
        ["<module>", "node:fs/promises.copyFile", "write"],
        ["<module>", "node:fs/promises.readdir", "list"],
        ["installedRelease", "node:fs/promises.readFile", "read"],
        ["installedRelease", "node:fs/promises.copyFile", "write"],
        ["<module>", "node:fs/promises.readFile", "read"],
        ["run", "node:fs/promises.open", "open"],
        ["run", "node:child_process.spawn", "spawn", "process.execPath"],
        ["run", "node:fs/promises.readFile", "read"],
        ["run", "node:fs/promises.mkdir", "write"],
        ["run", "node:fs/promises.writeFile", "write"],
        ["verifyBrowserAuthorization", "node:child_process.execFileSync", "spawn", "process.execPath"],
        ["verifyBrowserAuthorization", "node:fs/promises.writeFile", "write"],
        ["<module>", "node:fs/promises.writeFile", "write"],
        ["installedRelease", "scripts/stage-d-installed-run.ts#readInstalledHostArtifact", "wrapper"],
        ["installedRelease", "../runtime/supervisor-release-verification.mjs#verifySupervisorArchive", "wrapper"],
      ],
    ),
    ...classified(
      "scripts/smoke-stage-d-web-replicas.ts",
      "build-tooling",
      "Provision disposable browser qualification roots and installed daemons; the snapshot operations target only the fixture's temporary SQLite, WAL and workspace state.",
      [
        ["launch", "node:child_process.spawn", "spawn"],
        ["invokeBrowser", "node:child_process.spawn", "spawn", "process.execPath"],
        ["enrollWithInvitation", "node:fs/promises.mkdir", "write"],
        ["qualifyBetweenReplicas", "node:child_process.execFile", "spawn", "cc"],
        ["<module>", "node:fs/promises.mkdtemp", "write"],
        ["qualifyBetweenReplicas", "node:child_process.execFile", "spawn", "openssl"],
        ["qualifyBetweenReplicas", "node:fs/promises.readFile", "read"],
        ["qualifyBetweenReplicas", "node:fs/promises.writeFile", "write"],
        ["startArchivedWorkload", "node:fs/promises.writeFile", "write"],
        ["startEnrolledHost", "node:fs/promises.mkdir", "write"],
        ["qualifyBetweenReplicas", "node:sqlite.DatabaseSync", "sqlite"],
        ["qualifyBetweenReplicas", "node:sqlite.backup", "unresolved"],
        ["qualifyBetweenReplicas", "node:fs/promises.rm", "remove"],
        ["runInstalledQuestion", "node:fs/promises.readFile", "read"],
        ["runInstalledQuestion", "node:fs/promises.writeFile", "write"],
        ["qualifyBetweenReplicas", "node:child_process.execFile", "spawn", "process.execPath"],
        ["qualifyBetweenReplicas", "node:fs/promises.cp", "write"],
        ["qualifyBetweenReplicas", "node:fs/promises.mkdir", "write"],
        ["qualifyBetweenReplicas", "node:fs/promises.rename", "write"],
        ["<module>", "node:fs/promises.rm", "remove"],
        ["verifyProjectEffect", "scripts/stage-d-run-proof.ts#observeInstalledRun", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#seedInstalledSkill", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#observeEntryCheckpoint", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#observeMutationGates", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#prepareInstalledRun", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#seedControlQualificationTasks", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#prepareInstalledHost", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#readInstalledHostArtifact", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-run-proof.ts#observeInstalledRun", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#refuseInstalledRunnerAccess", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-installed-run.ts#restoreInstalledRunnerAccess", "wrapper"],
        ["sampleControl", "scripts/stage-d-control-qualification.ts#measureInstalledControl", "wrapper"],
        ["runInstalledQuestion", "scripts/stage-d-run-proof.ts#observeInstalledCheckpoint", "wrapper"],
        ["runInstalledQuestion", "scripts/stage-d-run-proof.ts#observeInstalledRun", "wrapper"],
        ["connectScratchHost", "node:fs/promises.writeFile", "write"],
        ["connectOpHost", "node:child_process.execFile", "spawn", "process.execPath"],
        ["qualifyBetweenReplicas", "scripts/stage-d-scratch.ts#qualifyInstalledScratch", "wrapper"],
        ["qualifyBetweenReplicas", "scripts/stage-d-remote-operational.ts#seedInstalledRemoteOperationalFixtures", "wrapper"],
      ],
    ),
    ...classified(
      "scripts/smoke-stage-d-web-startup.ts",
      "build-tooling",
      "CI exercises startup on disposable fixtures and removes only the temporary directory it owns.",
      [
        ["main", "node:fs/promises.mkdtemp", "write"],
        ["main", "node:child_process.spawn", "spawn", "process.execPath"],
        ["main", "node:fs/promises.rm", "remove"],
      ],
    ),
    ...classified(
      "scripts/stage-d-control-qualification.ts",
      "build-tooling",
      "Measure installed control acceptance through the isolated qualification fixture's native receipts and synthetic transfer bytes.",
      [
        ["measureInstalledControl", "node:sqlite.DatabaseSync", "sqlite"],
        ["measureInstalledControl", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "scripts/stage-d-installed-run.ts",
      "build-tooling",
      "Create disposable fixture repositories and run the supplied installed supervisor and its package smoke command from the qualification CLI.",
      [
        ["captureDuringEdit", "node:sqlite.DatabaseSync", "sqlite"],
        ["source", "node:fs/promises.readFile", "read"],
        ["captureDuringEdit", "node:fs/promises.writeFile", "write"],
        ["observeMutationGates", "scripts/stage-d-run-proof.ts#observeInstalledRun", "wrapper"],
        ["verifyWorkspaceMedia", "node:fs/promises.writeFile", "write"],
        ["verifyWorkspaceMedia", "node:fs/promises.rm", "remove"],
        ["observeEntryCheckpoint", "scripts/stage-d-run-proof.ts#observeInstalledRun", "wrapper"],
        ["observeEntryCheckpoint", "node:sqlite.DatabaseSync", "sqlite"],
        ["observeEntryCheckpoint", "node:fs/promises.readFile", "read"],
        ["prepareInstalledRun", "node:fs/promises.mkdir", "write"],
        ["prepareInstalledRun", "node:fs/promises.writeFile", "write"],
        ["readInstalledHostArtifact", "node:fs/promises.readFile", "read"],
        ["readInstalledHostArtifact", "node:child_process.execFile", "spawn", "process.execPath"],
        ["prepareInstalledHost", "node:fs/promises.mkdir", "write"],
        ["prepareInstalledHost", "node:child_process.execFile", "spawn", "git"],
        ["prepareInstalledHost", "node:fs/promises.writeFile", "write"],
        ["prepareInstalledHost", "node:fs/promises.chmod", "write"],
        ["prepareInstalledHost", "node:child_process.execFile", "spawn", "process.execPath"],
        ["refuseInstalledRunnerAccess", "node:fs/promises.writeFile", "write"],
        ["refuseInstalledRunnerAccess", "node:child_process.execFile", "spawn", "process.execPath"],
        ["restoreInstalledRunnerAccess", "node:fs/promises.rm", "remove"],
        ["restoreInstalledRunnerAccess", "node:child_process.execFile", "spawn", "process.execPath"],
        ["seedInstalledSkill", "node:fs/promises.mkdir", "write"],
        ["seedInstalledSkill", "node:fs/promises.writeFile", "write"],
        ["seedInstalledSkill", "lib/packages/attach.ts#attachPackage", "wrapper"],
        ["seedControlQualificationTasks", "node:fs/promises.mkdir", "write"],
        ["seedControlQualificationTasks", "node:fs/promises.writeFile", "write"],
      ],
    ),
    ...classified(
      "scripts/stage-d-run-proof.ts",
      "build-tooling",
      "Read the signed supervisor's native receipt from the disposable production proxy fixture; the Web server only projects events received through authenticated transport.",
      [
        ["openReceiptLedger", "node:sqlite.DatabaseSync", "sqlite"],
      ],
    ),
    ...classified(
      "scripts/stage-d-scratch.ts",
      "build-tooling",
      "Exercise installed Scratch input flows against disposable qualification fixtures by reading the fixture repository file and releasing the image barrier file.",
      [
        ["queueWhileBusy", "node:fs/promises.writeFile", "write"],
        ["checkScratchPeer", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "scripts/stage-d-remote-operational.ts",
      "build-tooling",
      "Seed disposable remote operational packages and verify installed supervisor receipts in Stage D qualification fixtures.",
      [
        ["seedInstalledRemoteOperationalFixtures", "node:fs/promises.mkdir", "write"],
        ["seedInstalledRemoteOperationalFixtures", "node:fs/promises.writeFile", "write"],
        ["seedInstalledRemoteOperationalFixtures", "lib/packages/attach.ts#attachPackage", "wrapper"],
        ["qualifyInstalledRemoteOperational", "scripts/stage-d-run-proof.ts#countPredecessorExecutedWorkloads", "wrapper"],
        ["qualifyInstalledRemoteOperational", "scripts/stage-d-run-proof.ts#observeInstalledOperationalRun", "wrapper"],
      ],
    ),
    ...classified(
      "scripts/smoke-production-image.ts",
      "build-tooling",
      "build/CI tooling over the checkout (.next artifacts, generated docs, image smoke); never runs inside the web process",
      [
        ["docker", "node:child_process.execFile", "spawn", "docker"],
        ["<module>", "node:child_process.execFile", "spawn", "docker"],
        ["<module>", "node:fs/promises.readFile", "read"],
      ],
    ),
    ...classified(
      "scripts/smoke-production-split-users.ts",
      "build-tooling",
      "CI provisions disposable Docker containers and verifies separate Linux service UIDs; never runs inside the web process",
      [["docker", "node:child_process.execFile", "spawn", "docker"]],
    ),
    ...classified(
      "scripts/validate-authored-flow.ts",
      "manager-flow-state",
      "operator CLIs over manager-owned package artifacts (install/import/export/validate); never run inside the web process",
      [
        [
          "main",
          "lib/flows/package-authoring.ts#readAuthoredFlowPackageDirectory",
          "wrapper",
        ],
      ],
    ),
    ...classified(
      "scripts/validate-package-compatibility.ts",
      "manager-flow-state",
      "operator CLIs over manager-owned package artifacts (install/import/export/validate); never run inside the web process",
      [
        [
          "validatePackageCompatibility",
          "lib/packages/manifest.ts#loadMaisterPackageManifest",
          "wrapper",
        ],
        [
          "validatePackageCompatibility",
          "lib/config.ts#loadFlowManifest",
          "wrapper",
        ],
      ],
    ),
  ];

export const filesystemWrapperInventory: readonly FilesystemWrapperEntry[] = [
  ...wrappers("../runtime/supervisor-release-verification.mjs", "build-tooling", [
    ["verifySupervisorArchive", true],
  ]),
  ...wrappers("scripts/stage-d-control-qualification.ts", "build-tooling", [
    ["measureInstalledControl", true],
  ]),
  ...wrappers("scripts/stage-d-installed-run.ts", "build-tooling", [
    ["observeEntryCheckpoint", true],
    ["observeMutationGates", true],
    ["prepareInstalledHost", true],
    ["prepareInstalledRun", true],
    ["readInstalledHostArtifact", true],
    ["refuseInstalledRunnerAccess", true],
    ["restoreInstalledRunnerAccess", true],
    ["seedControlQualificationTasks", true],
    ["seedInstalledSkill", true],
  ]),
  ...wrappers("scripts/stage-d-run-proof.ts", "build-tooling", [
    ["countPredecessorExecutedWorkloads", true],
    ["observeInstalledCheckpoint", true],
    ["observeInstalledOperationalRun", true],
    ["observeInstalledRun", true],
  ]),
  ...wrappers("scripts/stage-d-scratch.ts", "build-tooling", [
    ["qualifyInstalledScratch", true],
  ]),
  ...wrappers("scripts/stage-d-remote-operational.ts", "build-tooling", [
    ["seedInstalledRemoteOperationalFixtures", true],
  ]),
  ...wrappers("lib/media-review/pdf-page.ts", "manager-response-spool", [
    ["renderPdfPage", false],
  ]),
  ...wrappers(
    "lib/execution-host/runtime-object-multi-range.ts",
    "manager-response-spool",
    [
      ["createVerifiedSpoolStream", false],
      ["openVerifiedMultiRangeStream", false],
    ],
  ),
  ...wrappers("../runtime/package-skill-tree.ts", "repository-worktree", [
    ["confinedPackageSkillPath", true],
    ["packageSkillSourceDigest", true],
    ["packageSkillTreeDigest", true],
    ["projectPackageSkillTree", true],
    ["projectedPackageSkillDigests", true],
  ]),
  ...wrappers("lib/agents/effective.ts", "repository-worktree", [
    ["resolveCapturedProjectAgentDefinition", false],
  ]),
  ...wrappers(
    "lib/capabilities/capture-package-delivery.ts",
    "repository-worktree",
    [
      ["capturePackageDelivery", false],
      ["preparePackageDeliveryCapture", false],
    ],
  ),
  ...wrappers("lib/capabilities/package-skills.ts", "repository-worktree", [
    ["skillEntries", false],
    ["materializePackageSessionSkills", true],
    ["materializeSelectedPackageSkills", false],
    ["stagePackageSkillInputs", true],
    ["witnessPackageSkillView", true],
  ]),
  ...wrappers("lib/capabilities/selected-skills.ts", "repository-worktree", [
    ["assertSafeSelectedSkillDirectory", false],
    ["listAvailableProjectPackageSkills", false],
    ["resolveAgentSelectedSkills", false],
  ]),
  ...wrappers("../runtime/writable-checkpoint.ts", "repository-worktree", [
    ["digestWritableEntries", true],
  ]),
  ...wrappers("../runtime/writable-checkpoint-git.ts", "repository-worktree", [
    ["inspectConfinedNestedGit", true],
  ]),
  ...wrappers("lib/agents/writable-resume-snapshot.ts", "repository-worktree", [
    ["captureAssignedQuestionCheckpoint", false],
    ["captureParkedWritableWorktreeSnapshot", false],
    ["computeLocalWorktreeStateDigest", false],
    ["prepareAgentPermissionCheckpoint", false],
  ]),
  ...wrappers("lib/agents/writable-resume-verify.ts", "repository-worktree", [
    ["verifyAssignedPrimaryResumePreconditions", false],
  ]),
  ...wrappers(
    "lib/local-packages/catalog-operation.ts",
    "repository-worktree",
    [
      ["applyCatalogPreview", false],
      ["previewCatalogImport", false],
      ["readCatalogOperation", false],
      ["readCatalogRequestReceipt", false],
      ["reconcileCatalogApply", false],
      ["removeDeletedDraftCatalog", false],
    ],
  ),
  ...wrappers("lib/db/canonical-sql.ts", "build-tooling", [
    ["readCommittedCanonicalSql", false],
  ]),
  ...wrappers("lib/specialist-assignments/store.ts", "repository-worktree", [
    ["createSpecialistAssignment", false],
    ["createSpecialistAssignmentInTransaction", false],
  ]),
  // Numeric native process observation has no caller-selected filesystem path.
  ...wrappers("../runtime/process-group.ts", "repository-worktree", [
    ["inspectProcessGroup", false],
  ]),
  ...wrappers("lib/tasks/launch-capture-path.ts", "manager-flow-state", [
    ["assertManagedCapturePath", true],
  ]),
  ...wrappers("lib/agents/admission.ts", "repository-worktree", [
    ["launchAcceptedTaskAgentRun", false],
  ]),
  ...wrappers("lib/capabilities/materialize-bundle.ts", "repository-worktree", [
    ["materializeCapabilityBundlesIntoWorktree", false],
  ]),
  ...wrappers("lib/tasks/launch-agent-definition.ts", "repository-worktree", [
    ["captureTaskAgentPackage", false],
    ["frozenTaskAgentDefinition", false],
    ["pinnedTaskAgentDefinition", false],
  ]),
  ...wrappers("lib/tasks/launch-agent-definition.ts", "manager-flow-state", [
    ["captureTaskAgentDefinition", false],
  ]),
  ...wrappers(
    "lib/tasks/launch-capability-materialization.ts",
    "repository-worktree",
    [
      ["captureAcceptedDirectory", true],
      ["assertCapturedProjectionSymlinks", true],
      ["withTaskLaunchCapabilityBundles", false],
    ],
  ),
  ...wrappers("lib/tasks/launch-flow-assets.ts", "manager-flow-state", [
    ["prepareTaskLaunchFlowAssets", false],
    ["removeTaskLaunchFlowAssets", false],
    ["taskLaunchFlowAssetsPathForRun", false],
  ]),
  ...wrappers(
    "lib/tasks/launch-preparation-cleanup.ts",
    "repository-worktree",
    [
      ["cleanupTaskLaunchPreparation", false],
      ["sweepTaskLaunchPreparationCleanup", false],
    ],
  ),
  ...wrappers("lib/worktree-provenance.ts", "repository-worktree", [
    ["assertWorktreeProvenancePristine", true],
  ]),
  ...wrappers("lib/tasks/launch-execution.ts", "repository-worktree", [
    ["acceptedTaskLaunchExecution", false],
    ["assertFrozenTaskLaunchRepository", false],
    ["assertTaskLaunchMaterializationReceipt", false],
    ["assertTaskLaunchBoundWorkspace", false],
  ]),
  ...wrappers("lib/services/runs/flow-launch-workspace.ts", "manager-flow-state", [
    ["materializeFlowWorkspaceAndCaptureInputs", false],
  ]),
  ...wrappers("lib/agents/retry-allocation.ts", "repository-worktree", [
    ["allocateAgentRetryWorktree", false],
  ]),
  ...wrappers("lib/agents/retry.ts", "repository-worktree", [
    ["runAgentRetryAdmissionSweep", false],
  ]),
  ...wrappers("lib/gc/operational-disposition.ts", "repository-worktree", [
    ["disposeOperationalRun", false],
    ["sweepOperationalDispositions", false],
  ]),
  ...wrappers("lib/gc/operational-evidence.ts", "repository-worktree", [
    ["preserveOperationalEvidence", false],
  ]),
  ...wrappers("lib/agents/company-flow-workspace.ts", "repository-worktree", [
    ["prepareCompanyFlowWorkspace", false],
  ]),
  ...wrappers("lib/agents/package-contract.ts", "repository-worktree", [
    ["readPackageAgentSources", true],
    ["assertPackageOperationalContracts", true],
  ]),
  ...wrappers(
    "lib/project-config-persistence/git-conversation.ts",
    "repository-worktree",
    [["executeGitConversation", false]],
  ),
  ...wrappers(
    "lib/project-config-persistence/git-process.ts",
    "repository-worktree",
    [
      ["executeRepositoryGit", false],
      ["executeRepositoryGitBytes", false],
      ["executeReviewedRepositoryGit", false],
    ],
  ),
  ...wrappers(
    "lib/project-config-persistence/git-publication.ts",
    "repository-worktree",
    [["prepareConfigCommit", false]],
  ),
  ...wrappers(
    "lib/project-config-persistence/policy.ts",
    "repository-worktree",
    [
      ["repositoryPolicyDigest", false],
      ["readRepositoryHook", false],
    ],
  ),
  ...wrappers(
    "lib/project-config-persistence/projection.ts",
    "repository-worktree",
    [["reviewPackageSources", true]],
  ),
  ...wrappers(
    "lib/project-config-persistence/publication-state.ts",
    "repository-worktree",
    [
      ["assertPartialPublicationSeam", false],
      ["assertPublicationSeam", false],
      ["inspectPartialPublication", false],
      ["unpublishedOperationCanClose", false],
      ["assertReservedPublicationSeam", false],
    ],
  ),
  ...wrappers(
    "lib/project-config-persistence/index-reservation.ts",
    "repository-worktree",
    [
      ["writeIndexReservationMarker", false],
      ["verifyIndexReservation", false],
      ["linkIndexReservation", false],
      ["discardUnlinkedIndexMarker", false],
      ["retireIndexReservation", false],
    ],
  ),
  ...wrappers(
    "lib/project-config-persistence/repository-lock.ts",
    "repository-worktree",
    [
      ["acquireRepositoryFence", false],
      ["commonGitDirectory", false],
      ["withRepositoryMutationFence", false],
    ],
  ),
  ...wrappers(
    "lib/project-config-persistence/repository-fence-claim.ts",
    "repository-worktree",
    [["acquireRepositoryFenceClaim", false]],
  ),
  ...wrappers(
    "lib/project-config-persistence/review-files.ts",
    "repository-worktree",
    [
      ["configReviewRoot", false],
      ["writeConfigReviewFiles", false],
    ],
  ),
  ...wrappers(
    "lib/project-config-persistence/cleanup.ts",
    "repository-worktree",
    [
      ["cleanupConfigOperation", false],
      ["pruneConfigReviews", false],
    ],
  ),
  ...wrappers("lib/project-config-persistence/push.ts", "repository-worktree", [
    ["previewConfigurationPush", false],
    ["confirmConfigurationPush", false],
    ["recoverConfigurationPushes", false],
    ["recoverAcceptedConfigurationPushes", false],
    ["pruneConfigurationPushReviews", false],
  ]),
  ...wrappers(
    "lib/project-config-persistence/push-gate.ts",
    "repository-worktree",
    [["writeReviewedPushGate", false]],
  ),
  ...wrappers(
    "lib/project-config-persistence/service.ts",
    "repository-worktree",
    [
      ["confirmProjectConfiguration", false],
      ["previewProjectConfiguration", false],
    ],
  ),
  ...wrappers(
    "lib/project-config-persistence/status.ts",
    "repository-worktree",
    [
      ["statusForObservation", true],
      ["currentConfigStatus", false],
      ["inspectRepository", false],
    ],
  ),

  ...wrappers(
    "lib/execution-host/runtime-object-response.ts",
    "manager-response-spool",
    [
      ["openQueuedRuntimeObjectResponse", false],
      ["openVerifiedRuntimeObjectResponse", false],
      ["verifyRuntimeObjectResponse", false],
    ],
  ),
  ...wrappers(
    "app/api/admin/agents/[agentId]/route.ts",
    "repository-worktree",
    [["GET", false]],
  ),
  ...wrappers("app/api/projects/route.ts", "repository-worktree", [
    ["POST", false],
  ]),
  ...wrappers("lib/agents/dirty-watchdog.ts", "repository-worktree", [
    ["materializeAgentReadOnlySettings", false],
  ]),
  ...wrappers("lib/queries/project-directory.ts", "repository-worktree", [
    ["getProjectDirectory", false],
  ]),
  ...wrappers("lib/librarian/workspace.ts", "repository-worktree", [
    ["ensureLibrarianWorkspace", false],
  ]),
  ...wrappers("lib/spaces/toolset.ts", "repository-worktree", [
    ["ensureSpaceLibrarianWorkspace", false],
  ]),
  ...wrappers("lib/agents/effective.ts", "repository-worktree", [
    ["projectAgentDefinitionReader", false],
    ["readInstalledAgentDefinition", false],
    ["resolveEffectiveAgentDefinition", false],
    ["resolveInstalledAgentDefinition", false],
  ]),
  ...wrappers("../runtime/facade-launch.ts", "repository-worktree", [
    ["resolveFacadeLaunch", false],
  ]),
  ...wrappers(
    "lib/agents/finalization/context-and-evidence.ts",
    "repository-worktree",
    [["prepareFinalizationEvidence", false]],
  ),
  ...wrappers("lib/agents/flow-binding.ts", "repository-worktree", [
    ["resolveFlowBoundAgent", false],
  ]),
  ...wrappers("lib/agents/admission.ts", "repository-worktree", [
    ["launchAgentRun", false],
    ["launchConsensusDraftAgentRun", false],
  ]),
  ...wrappers("lib/agents/session-prompt-assembly.ts", "repository-worktree", [
    ["assemblePromptAndCapabilities", false],
  ]),
  ...wrappers("lib/agents/session-workspace-prep.ts", "repository-worktree", [
    ["prepareLocalWorkspaceCheckout", false],
  ]),
  ...wrappers("lib/agents/profile-mcp.ts", "repository-worktree", [
    ["packageSkillMaterializationRoots", false],
  ]),
  ...wrappers("lib/agents/preparation-resource.ts", "repository-worktree", [
    ["canonicalPreparationPath", true],
    ["agentPreparationResourceId", true],
  ]),
  ...wrappers("lib/agents/preparation-workspace.ts", "repository-worktree", [
    ["acquirePreparationWorkspace", false],
    ["openAgentPreparation", false],
  ]),
  ...wrappers(
    "lib/project-config-persistence/repository-lock.ts",
    "repository-worktree",
    [["acquireRepositoryMutationFence", false]],
  ),
  ...wrappers("lib/agents/materialization-lock.ts", "repository-worktree", [
    ["tryAcquireMaterializationLock", false],
  ]),
  ...wrappers("lib/agents/materialization-manifest.ts", "repository-worktree", [
    ["agentMaterializationPathsForRun", false],
    ["agentMaterializationWitnessPathsForRun", false],
    ["assertSafeAgentMaterializationPath", false],
    ["listAgentMaterializationRunIds", false],
    ["materializeWithAgentLease", false],
    ["releaseAgentMaterialization", false],
    ["withAgentMaterializationLock", false],
  ]),
  ...wrappers("lib/agents/memory-store.ts", "manager-flow-state", [
    ["clearAgentMemoryCas", false],
    ["readAgentMemory", false],
    ["readAgentMemoryRaw", false],
    ["writeAgentMemory", false],
    ["writeAgentMemoryCas", false],
  ]),
  ...wrappers("lib/agents/registry.ts", "repository-worktree", [
    ["registerPackageAgents", false],
    ["resyncAgents", false],
  ]),
  ...wrappers("lib/atomic.ts", "manager-flow-state", [
    ["atomicWriteBuffer", true],
    ["atomicWriteJson", true],
    ["atomicWriteText", true],
  ]),
  ...wrappers("lib/auto-promotion/readers.ts", "repository-worktree", [
    ["buildAutoPromotionReaders", false],
  ]),
  ...wrappers("lib/capabilities/adapter-home.ts", "repository-worktree", [
    ["materializeOperationalAdapterCapabilityHome", false],
    ["materializeAdapterCapabilityHome", false],
    ["materializeFlowAuthoringSkill", false],
    ["materializeSubagentDefinition", false],
  ]),
  ...wrappers("lib/capabilities/cleanup.ts", "repository-worktree", [
    ["cleanupNodeMaterialization", false],
    ["cleanupRunMaterializations", false],
    ["runCapabilitiesCleanupSweep", false],
  ]),
  ...wrappers("lib/capabilities/package-skills.ts", "repository-worktree", [
    ["materializeCapturedWorkspacePackageSkills", false],
    ["materializeWorkspacePackageSkills", false],
    ["workspacePackageSkillsPrompt", false],
  ]),
  ...wrappers("lib/capabilities/import.ts", "repository-worktree", [
    ["bindPreparedCapability", false],
    ["installAndIngestCapabilityImports", false],
    ["installCapabilityRevision", false],
    ["prepareCapabilityRevision", false],
  ]),
  ...wrappers("lib/capabilities/materialize-bundle.ts", "repository-worktree", [
    ["copyBundleArtifactsToWorktree", false],
    ["ensureWorktreeGitignore", false],
    ["materializeProjectBundlesIntoWorktree", false],
    ["writeAiFactoryConfigOverride", false],
  ]),
  ...wrappers("lib/capabilities/materialize.ts", "repository-worktree", [
    ["ensureWorktreeGitExclude", false],
    ["materializeCapabilityProfile", false],
  ]),
  ...wrappers("lib/capabilities/settings-ownership.ts", "repository-worktree", [
    ["materializeCapabilitySettings", false],
    ["readSettingsOwner", false],
    ["reclaimAgentL2Settings", false],
    ["reclaimCapabilitySettings", false],
  ]),
  ...wrappers("lib/config.ts", "manager-flow-state", [
    ["loadFlowManifest", true],
    ["loadProjectConfig", true],
    ["loadRetainedFlowManifest", true],
    ["readAndValidateFormSchemaDoc", true],
    ["readFormSchemaDocWithBytes", true],
    ["readHitlFormSchemaDoc", true],
    ["resolveOutputResultSchema", true],
    ["resolveOutputResultSchemaWithIdentity", true],
  ]),
  ...wrappers("lib/context-mounts/operational-lock.ts", "manager-flow-state", [
    ["withOperationalContextLock", false],
  ]),
  ...wrappers("lib/context-mounts/service.ts", "repository-worktree", [
    ["materializeOperationalContextMounts", false],
  ]),
  ...wrappers("lib/context-mounts/terminal.ts", "manager-flow-state", [
    ["checkContextMountDirt", false],
    ["releaseRunContextMounts", false],
    ["releaseOperationalContextMounts", false],
  ]),
  ...wrappers("lib/db/check-migrations.ts", "migration-tooling", [
    ["assertDatabaseNotAheadOfBinary", false],
    ["findAppliedUnknownToJournal", false],
    ["findMainMigrationJournalEntry", false],
    ["findPendingBrainMigrations", false],
    ["findPendingMigrations", false],
    ["mainMigrationHash", false],
    ["readMainMigrationJournal", false],
  ]),
  ...wrappers("lib/db/m43-cutover-migration-root.ts", "migration-tooling", [
    ["createMigrationRootBefore", false],
    ["createMigrationRootThrough", false],
  ]),
  ...wrappers("lib/evaluations/evidence/store.ts", "manager-evidence", [
    ["readEvidenceBlob", false],
  ]),
  ...wrappers("lib/evaluations/method.ts", "manager-evidence", [
    ["loadEvaluationMethod", false],
  ]),
  ...wrappers("lib/execution-host/adoption.ts", "repository-worktree", [
    ["ensureWorkspaceAdopted", false],
    ["loadWorkspaceSpecInput", false],
  ]),
  ...wrappers("lib/execution-host/import-maintenance.ts", "operator-import", [
    ["readOperatorImportManifest", true],
  ]),
  ...wrappers("lib/agent-memory-vault/import-legacy.ts", "operator-import", [
    ["importLegacyAgentMemory", true],
  ]),
  ...wrappers("lib/agent-memory-vault/legacy-source.ts", "operator-import", [
    ["cleanupLegacyMemoryText", true],
    ["legacyDirectories", true],
    ["readLegacyMemoryText", true],
  ]),
  ...wrappers(
    "lib/execution-host/capability-profile.ts",
    "repository-worktree",
    [["publishCapabilityBundle", false]],
  ),
  ...wrappers(
    "lib/execution-host/events/lifecycle-projector.ts",
    "migration-tooling",
    [["reconcileSkippedSessionCrashes", false]],
  ),
  ...wrappers(
    "lib/execution-host/workspace-input-capture.ts",
    "manager-flow-state",
    [
      ["captureAddressedAgentPackages", false],
      ["captureAddressedSelectedSkills", false],
      ["captureWorkspaceBundles", false],
      ["captureWorkspaceFlowAssets", true],
    ],
  ),
  ...wrappers("lib/flows.ts", "manager-flow-state", [
    ["ensureSymlink", true],
    ["gitClone", true],
    ["gitRevParseHead", true],
    ["installAuthoredFlowPackageBridge", false],
    ["installFlowPlugin", false],
    ["installRevision", false],
    ["isLocalDirectorySource", true],
    ["repairPackageRootSchemaCache", false],
  ]),
  ...wrappers("lib/flows/authored-bridge.ts", "manager-flow-state", [
    ["bridgePublishedAuthoredFlow", false],
  ]),
  ...wrappers("lib/flows/graph/artifact-content.ts", "manager-flow-state", [
    ["resolveArtifactContent", false],
    ["readRetainedArtifactFile", false],
    ["captureExternalArtifactText", false],
  ]),
  ...wrappers("lib/runs/rework-claim-produces.ts", "manager-flow-state", [
    ["captureReworkProducedFiles", false],
  ]),
  ...wrappers("lib/flows/graph/consensus/runtime.ts", "manager-flow-state", [
    ["runConsensusNode", false],
  ]),
  ...wrappers("lib/flows/graph/mutation-check.ts", "manager-flow-state", [
    ["captureNodeStartHead", true],
    ["readNodeStartHead", true],
    ["touchedPaths", false],
  ]),
  ...wrappers("lib/flows/graph/cli-output-path.ts", "manager-flow-state", [
    ["readCliOutputFile", true],
  ]),
  ...wrappers("lib/flows/graph/run-context.ts", "manager-flow-state", [
    ["ensureRunContextExcluded", false],
    ["isRunContextWriteSafe", false],
  ]),
  ...wrappers("lib/flows/graph/runner/post-action-artifacts.ts", "manager-flow-state", [
    ["captureAndRecordNodeArtifacts", false],
  ]),
  ...wrappers("lib/flows/graph/runner/hitl.ts", "manager-flow-state", [
    ["escalateAutoRetryExhaustion", false],
    ["runFormCollect", false],
    ["runReviewHuman", false],
  ]),
  ...wrappers("lib/flows/graph/workspace-checkpoint.ts", "repository-worktree", [
    ["captureCheckpoint", false],
    ["captureScratchCheckpoint", true],
    ["captureWorkspaceTree", false],
  ]),
  ...wrappers("lib/flows/lifecycle.ts", "manager-flow-state", [
    ["removeRevision", false],
    ["upgradePreview", false],
  ]),
  ...wrappers("lib/flows/package-authoring.ts", "manager-flow-state", [
    ["readAuthoredFlowPackageDirectory", true],
    ["writeAuthoredFlowPackageDirectory", true],
  ]),
  ...wrappers("lib/flows/package-content.ts", "manager-flow-state", [
    ["listInstalledPackageFiles", true],
    ["readInstalledPackageFile", true],
    ["readInstalledPackageImage", true],
    ["resolveConfinedFlowYaml", true],
  ]),
  ...wrappers("lib/flows/requirements-check.ts", "manager-flow-state", [
    ["checkFlowRequirements", false],
  ]),
  ...wrappers("lib/flows/runner-cli.ts", "manager-flow-state", [
    ["runCliStep", false],
  ]),
  ...wrappers("lib/gc/agent-materialization-gc.ts", "repository-worktree", [
    ["discoverAgentMaterializationCandidateRoots", false],
    ["runAgentMaterializationCleanupSweep", false],
  ]),
  ...wrappers("lib/gc/context-mount-gc.ts", "repository-worktree", [
    ["runContextMountGcSweep", false],
  ]),
  ...wrappers("lib/gc/ephemeral-agent-gc.ts", "repository-worktree", [
    ["runEphemeralAgentGcSweep", false],
  ]),
  ...wrappers("lib/gc/plain-agent-directory-gc.ts", "repository-worktree", [
    ["removeOwnedPlainAgentDirectory", true],
  ]),
  ...wrappers("lib/gc/revision-gc.ts", "repository-worktree", [
    ["runRevisionGcSweep", false],
  ]),
  ...wrappers("lib/gc/workspace-reconciler.ts", "repository-worktree", [
    ["runWorkspaceReconciliationSweep", false],
  ]),
  ...wrappers("lib/instance-config.ts", "manager-flow-state", [
    ["hostToolStatus", false],
    ["probeTool", false],
  ]),
  ...wrappers("lib/memory-authoring/settings.ts", "manager-flow-state", [
    ["loadBundledMemoryAuthoring", false],
    ["readMemoryAuthoringSettings", false],
  ]),
  ...wrappers("lib/local-packages/bom.ts", "repository-worktree", [
    ["getLocalPackageBom", false],
    ["localPackageSource", false],
  ]),
  ...wrappers(
    "lib/local-packages/create-flow-operation.ts",
    "repository-worktree",
    [
      ["readCreationJournal", false],
      ["removeCreationJournal", false],
      ["writeCreationJournal", false],
    ],
  ),
  ...wrappers("lib/local-packages/divergence.ts", "repository-worktree", [
    ["computeUpstreamDivergence", false],
    ["loadInstallDir", false],
  ]),
  ...wrappers("lib/local-packages/fork.ts", "repository-worktree", [
    ["forkElementToDefault", false],
    ["forkElementToNewLocal", false],
    ["forkPackageToLocal", false],
  ]),
  ...wrappers("lib/local-packages/git.ts", "repository-worktree", [
    ["ensureLocalPackageGitExclude", false],
    ["gitCommitWorkingDir", false],
    ["gitDiffNoIndex", true],
    ["gitDiscardPaths", false],
    ["gitHeadSha", true],
    ["gitInitWithCommit", true],
    ["gitMergeFile", true],
    ["gitRemoteDefaultBranch", false],
    ["gitSetPublishBranchToHead", false],
    ["gitSetRemote", false],
  ]),
  ...wrappers("lib/local-packages/import.ts", "repository-worktree", [
    ["commitImport", false],
  ]),
  ...wrappers("lib/local-packages/paths.ts", "repository-worktree", [
    ["resolveWithinWorkingDir", true],
  ]),
  ...wrappers("lib/local-packages/service.ts", "repository-worktree", [
    ["addFlowToLocalPackage", false],
    ["assertPackageCommittable", false],
    ["assertPackageCuttable", false],
    ["claimLocalPackageWorkingDir", false],
    ["cleanCopyExcludingGit", false],
    ["commitWorkingDir", false],
    ["createLocalPackage", false],
    ["createLocalPackageWithFlow", false],
    ["deleteLocalPackage", false],
    ["deleteWorkingDirFile", false],
    ["ensureDefaultLocalPackage", false],
    ["exportWorkingDir", false],
    ["listFiles", false],
    ["readFileContent", false],
    ["readWorkingDirArtifactFiles", false],
    ["recoverLocalPackageCreation", false],
    ["registerFlowElementInManifest", false],
    ["removeOwnedLocalPackageWorkingDir", false],
    ["uniqueSlugForName", false],
    ["writeWorkingDirFile", false],
  ]),
  ...wrappers("lib/local-packages/sync-merge.ts", "repository-worktree", [
    ["mergeTrees", false],
  ]),
  ...wrappers("lib/local-packages/sync.ts", "repository-worktree", [
    ["resolveSync", false],
  ]),
  ...wrappers("lib/local-packages/versions.ts", "repository-worktree", [
    ["applyPackageVersionChoices", false],
    ["cutLocalPackageVersion", false],
  ]),
  ...wrappers(
    "lib/project-dependencies/content-digest.ts",
    "repository-worktree",
    [
      ["localDirectoryContentDigest", true],
      ["confinedPackageDirectory", true],
      ["materialLayoutDigest", true],
      ["containsSourceMaterial", true],
    ],
  ),
  ...wrappers("lib/project-dependencies/flow-links.ts", "repository-worktree", [
    ["validateProjectFlowLink", true],
    ["finishFlowLinkPublication", false],
    ["serviceFlowLinkPublication", false],
  ]),
  ...wrappers("lib/project-dependencies/material.ts", "repository-worktree", [
    ["publishMaterial", true],
    ["snapshotLocalMaterial", true],
  ]),
  ...wrappers(
    "lib/project-dependencies/setup-identity.ts",
    "repository-worktree",
    [["identifyHistoricalSetups", false]],
  ),
  ...wrappers("lib/project-dependencies/setup.ts", "repository-worktree", [
    ["runMaterialSetup", true],
  ]),
  ...wrappers("lib/registration-directory.ts", "repository-worktree", [
    ["createRegistrationDirectory", true],
    ["cleanRegistrationDirectory", true],
  ]),
  ...wrappers("lib/packages/attach.ts", "repository-worktree", [
    ["attachPackage", true],
    ["changeLaunchPackage", true],
    ["installPackageRevision", false],
    ["prepareManualPackageMutation", false],
    ["preparePackageMembers", true],
    ["trustPackageRevision", false],
    ["upgradeAttachment", true],
  ]),
  ...wrappers("lib/packages/catalog.ts", "repository-worktree", [
    ["createPackageSource", false],
    ["refreshPackageSource", false],
    ["refreshStaleSources", false],
  ]),
  ...wrappers("lib/packages/install.ts", "repository-worktree", [
    ["installPackage", false],
    ["resolvePackageSource", false],
  ]),
  ...wrappers("lib/packages/manifest.ts", "repository-worktree", [
    ["loadMaisterPackageManifest", true],
  ]),
  ...wrappers("lib/repo-source.ts", "repository-worktree", [
    ["assertGitAvailable", false],
    ["cloneRepo", true],
    ["detectGhAuth", false],
    ["gitInit", true],
    ["isGitRepo", true],
    ["readRemoteOrigin", true],
    ["resolveProjectSource", false],
  ]),
  ...wrappers("lib/runs/hook-trip.ts", "manager-flow-state", [
    ["escalateHookTrip", false],
    ["publishHookTrip", false],
  ]),
  ...wrappers("lib/runs/keepalive-sweeper.ts", "manager-flow-state", [
    ["runSweepTick", false],
  ]),
  ...wrappers("lib/runs/node-interrupt.ts", "manager-flow-state", [
    ["escalateNodeInterrupt", false],
    ["parkNodeForHostPressure", false],
  ]),
  ...wrappers("lib/runs/node-restart-checkpoint.ts", "repository-worktree", [
    ["applyNodeRestartCheckpoint", false],
    ["loadNodeRestartCheckpointPreview", false],
  ]),
  ...wrappers("../runtime/pull-request-state.ts", "repository-worktree", [
    ["getPrState", false],
  ]),
  ...wrappers("lib/scheduler/handlers/command.ts", "manager-flow-state", [
    ["runCommandJob", false],
  ]),
  ...wrappers(
    "lib/scratch-runs/branch-history.ts",
    "repository-worktree",
    [
      ["assertScratchBranchFiles", true],
      ["readStagedBranchUploads", true],
    ],
  ),
  ...wrappers(
    "lib/scratch-runs/local-package-materialization.ts",
    "repository-worktree",
    [["cleanupLocalPackageAssistantMaterialization", false]],
  ),
  ...wrappers(
    "lib/services/gate-chat-turn-completion.ts",
    "repository-worktree",
    [["senseAndRestore", false]],
  ),
  ...wrappers("lib/services/gate-chat.ts", "repository-worktree", [
    ["sendGateChatTurn", false],
  ]),
  ...wrappers(
    "lib/stand-operations/authority-runtime.ts",
    "manager-flow-state",
    [["startConfiguredStandAuthority", false]],
  ),
  ...wrappers("lib/studio/flow-assistant/action-log.ts", "manager-flow-state", [
    ["appendFlowAssistantActionLog", false],
  ]),
  ...wrappers("lib/worktree-provenance.ts", "repository-worktree", [
    ["ensureWorktreeProvenance", false],
    ["hasManagedWorktreeProvenance", false],
    ["installWorktreeProvenance", false],
    ["readWorktreeProvenanceForPromotion", false],
    ["readWorktreeProvenanceMetadata", false],
  ]),
  ...wrappers("lib/worktree/git-exec.ts", "repository-worktree", [
    ["pathExists", true],
    ["streamGitTruncatedTo", true],
    ["withIntentToAddTempIndex", true],
    ["withTempIndexCopy", true],
  ]),
  ...wrappers("lib/worktree/branches.ts", "repository-worktree", [
    ["inspectDeliveryBase", true],
    ["inspectSourceCommit", true],
    ["resolveBaseRef", false],
    ["resolveRefSha", false],
    ["verifyTrackedPathAbsent", true],
  ]),
  ...wrappers("lib/worktree/diff.ts", "repository-worktree", [
    ["diffWorkingTree", false],
    ["diffWorkingTreeChangeStats", false],
  ]),
  ...wrappers("lib/worktree/working-tree.ts", "repository-worktree", [
    ["snapshotDirtyWorktree", false],
    ["statusPorcelain", false],
  ]),
  ...wrappers("lib/worktree/preview.ts", "repository-worktree", [
    ["readLocalCommittedWorkspace", false],
    ["readLocalWorktreeChangePreview", false],
    ["readLocalWorktreeMedia", false],
  ]),
  ...wrappers("lib/worktree/tree.ts", "repository-worktree", [
    ["readBlob", false],
  ]),
  ...wrappers("lib/worktree/lifecycle.ts", "repository-worktree", [
    ["pruneWorktrees", false],
  ]),
  ...wrappers("lib/worktree/remotes.ts", "repository-worktree", [
    ["fetchRemote", false],
    ["pushBranch", false],
    ["remoteBranchHead", false],
  ]),
  ...wrappers("lib/worktree/sync.ts", "repository-worktree", [
    ["hasConflictMarkers", false],
  ]),
  ...wrappers("../runtime/operational-integrity.ts", "repository-worktree", [
    ["captureOperationalBaselineCore", false],
    ["captureOperationalBaselineWithMetrics", false],
    ["captureOperationalGenerationCore", false],
    ["captureOperationalGenerationWithMetrics", false],
    ["createNodeOperationalIntegrityFs", false],
    ["verifyOperationalIntegrityCore", false],
    ["verifyOperationalIntegrityWithMetrics", false],
  ]),
  ...wrappers("../runtime/git-preview-objects.ts", "repository-worktree", [
    ["isolatedGitPreviewObjects", true],
  ]),
  // ADR-181 D14: path-generic — the caller chooses which recorded paths to
  // stat, so each caller is enumerated above.
  ...wrappers("lib/workbench-git/presence.ts", "repository-worktree", [
    ["worktreePresence", true],
  ]),
  ...wrappers("scripts/legacy-import/inventory.ts", "operator-import", [
    ["inventoryLegacyRun", true],
    ["walkRunDirectory", true],
  ]),
  ...wrappers("scripts/legacy-import/manifest-store.ts", "operator-import", [
    ["openImportManifestStore", true],
    ["readImportManifestRows", true],
  ]),
];

export const pathGenericWrappers: ReadonlySet<string> = new Set(
  filesystemWrapperInventory
    .filter((entry) => entry.pathGeneric)
    .map((entry) => entry.wrapper),
);
