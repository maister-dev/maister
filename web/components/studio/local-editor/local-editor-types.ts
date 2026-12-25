import type { FlowEditorTabsLabels } from "@/components/flows/flow-editor-tabs";
import type { PackageFilesEditorLabels } from "@/components/flows/package-files-editor";
import type { EditorLockSnapshot } from "@/components/flows/use-editor-lock";
import type { ChangeReviewDialogLabels } from "@/components/studio/change-review-dialog";
import type { LocalPackageDiffLabels } from "@/components/studio/local-package-diff-drawer";
import type { StudioAiTabLabels } from "@/components/studio/studio-ai-tab";
import type { DivergenceCutOption } from "@/components/studio/upstream-divergence-drawer";
import type {
  SyncOptions,
  SyncPendingState,
} from "@/components/studio/upstream-sync-controls";
import type { DiffViewLabels } from "@/components/workbench/diff-view";
import type {
  AuthoredFlowPackageFile,
  AuthoredFlowPackageFileKind,
} from "@/lib/catalog/authored-types";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { AssistantRunnerSource } from "@/lib/flows/editor/reference-sources";
import type { FlowLayout } from "@/lib/flows/graph/presentation-layout";
import type { GraphTopology } from "@/lib/queries/flow-graph-view";
import type { PackageBom } from "@/lib/queries/package-bom";
import type { PlatformMcpCatalogEntry } from "@/lib/queries/platform-mcp-catalog";

export type LocalPackageEditorProps = {
  packageId: string;
  canManage: boolean;
  initialLock: LockSnapshot;
  initialTitle: string;
  identity: { project: string; slug: string; kind: string };
  flowPath: string | null;
  skillId: string | null;
  initialYaml: string;
  initialManifest: FlowYamlV1 | null;
  topology: GraphTopology | null;
  layout: FlowLayout | null;
  diff: string;
  canvasAvailable: boolean;
  blockingValidationMessage: string | null;
  files: AuthoredFlowPackageFile[];
  bom: PackageBom;
  labels: LocalPackageEditorLabels;
  filesLabels: PackageFilesEditorLabels;
  fileKindLabels: Record<AuthoredFlowPackageFileKind, string>;
  mcpCatalog: PlatformMcpCatalogEntry[];
  divergence: { cuts: DivergenceCutOption[] } | null;
  sync: { pending: SyncPendingState | null; options: SyncOptions } | null;
  recoveryStatus?: "ready" | "recovering" | "recovery_required";
};

// Client-projected lock state (Date → ISO string for the RSC boundary).
// One shape shared with the authored editor via the common hook.
export type LockSnapshot = EditorLockSnapshot;

export type AssistantRunnersResponse = {
  runners: AssistantRunnerSource[];
  defaultRunnerId?: string | null;
};

export type LocalPackageEditorLabels = {
  editor: FlowEditorTabsLabels;
  readOnlyHeld: string; // non-ICU "Locked by $holder — read-only."
  readOnlyUnknownHolder: string;
  lockLost: string;
  reload: string;
  saving: string;
  saved: string;
  saveFailed: string;
  diff: LocalPackageDiffLabels;
  diffView: DiffViewLabels;
  tabAi: string;
  aiWorking: string;
  aiCollapse: string;
  aiExpand: string;
  ai: StudioAiTabLabels;
  home: { save: string };
  crumbStudio: string;
  crumbLocal: string;
  endEdit: string;
  commitState: string;
  changeReview: ChangeReviewDialogLabels;
};

export type SaveStatus =
  | { kind: "idle" }
  | { kind: "saving" }
  | { kind: "saved" }
  | { kind: "error"; message: string }
  | { kind: "conflict" };
