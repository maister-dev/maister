import type {
  IsolationIntent,
  IsolationOwner,
} from "../../../runtime/execution-isolation";
import type { EffectiveIsolationPolicy } from "../../../runtime/isolation-access-policy";

type SettingsSource = Readonly<{ id: string; revision: number }>;

export type StoredIsolationSourceRevisions = Readonly<{
  platform: number;
  project: SettingsSource | null;
  runner: SettingsSource | null;
  authorityDigest: string;
}>;

export type StoredIsolationDecision = Readonly<{
  version: 1;
  slot: string;
  runnerId: string | null;
  required: boolean;
  policy: EffectiveIsolationPolicy;
  policyDigest: string;
  sourceRevisions: StoredIsolationSourceRevisions;
}>;

export type StoredIsolationCapture = Readonly<{
  slots: readonly StoredIsolationDecision[];
  workspace: StoredIsolationDecision | null;
}>;

export type StoredIsolationOwner =
  | Extract<
      IsolationOwner,
      { kind: "acp_session" | "workspace_command" | "project_setup" }
    >
  | (Extract<IsolationOwner, { kind: "mcp_probe" | "runner_probe" }> &
      Readonly<{
        kind: "mcp_probe";
        scope: Readonly<{ kind: "project"; projectId: string }>;
      }>);

export type StoredIsolationIntent = Omit<IsolationIntent, "owner"> &
  Readonly<{ owner: StoredIsolationOwner }>;
