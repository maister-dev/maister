import assert from "node:assert/strict";

import { STRUCTURED_ASK_FILE_RUNNER } from "../runtime/structured-ask-capability.ts";
import { listAdapterRuntimes } from "../supervisor/src/adapter-registry.ts";
import { ADAPTER_SUPPORT } from "../web/lib/acp-runners/adapter-support.ts";

type SharedAdapterContract = {
  readonly id: string;
  readonly binaryId: string;
  readonly launchCommand: readonly string[];
  readonly contextCompaction: boolean;
  readonly readOnlyCapable: boolean;
  readonly readOnlySessionSmoke: "required" | "not_required";
  readonly capabilityEnforcementSmoke: "required" | "not_required";
  readonly nativeSubagentProhibitionSmoke: "required" | "not_required";
  readonly readOnlyMaterializer: "claude-settings" | "none";
  readonly modelChannel: "settings_local" | "set_session_model" | "advisory";
  readonly resumeStrategy:
    | "session_resume"
    | "load_session_pending_smoke"
    | "session_resume_pending_smoke";
  readonly permissionPolicies: readonly ("default" | "dangerously_skip_permissions")[];
  readonly providerKinds: readonly string[];
};

const webContracts: SharedAdapterContract[] = ADAPTER_SUPPORT.map((adapter) => ({
  id: adapter.id,
  binaryId: adapter.binaryId,
  launchCommand: [...adapter.launchCommandHint],
  contextCompaction: adapter.contextCompaction,
  readOnlyCapable: adapter.readOnlyCapable,
  readOnlySessionSmoke: adapter.readOnlySessionSmoke,
  capabilityEnforcementSmoke: adapter.capabilityEnforcementSmoke,
  nativeSubagentProhibitionSmoke: adapter.nativeSubagentProhibitionSmoke,
  readOnlyMaterializer: adapter.readOnlyMaterializer,
  modelChannel: adapter.modelChannel,
  resumeStrategy: adapter.resumeStrategy,
  permissionPolicies: [...adapter.permissionPolicies],
  providerKinds: [...adapter.providerKinds],
}));

const supervisorContracts: SharedAdapterContract[] = listAdapterRuntimes().map(
  (adapter) => ({
    id: adapter.id,
    binaryId: adapter.defaultBinary,
    launchCommand: [adapter.defaultBinary, ...adapter.defaultArgs],
    contextCompaction: adapter.contextCompaction,
    readOnlyCapable: adapter.readOnlyCapable,
    readOnlySessionSmoke: adapter.readOnlySessionSmoke,
    capabilityEnforcementSmoke: adapter.capabilityEnforcementSmoke,
    nativeSubagentProhibitionSmoke: adapter.nativeSubagentProhibitionSmoke,
    readOnlyMaterializer: adapter.readOnlyMaterializer,
    modelChannel: adapter.modelChannel,
    resumeStrategy: adapter.resumeStrategy,
    permissionPolicies: [...adapter.permissionPolicies],
    providerKinds: [...adapter.providerKinds],
  }),
);

assert.deepStrictEqual(
  webContracts,
  supervisorContracts,
  "web and supervisor adapter descriptor mirrors differ",
);

for (const contract of webContracts) {
  assert.equal(
    STRUCTURED_ASK_FILE_RUNNER.test(`${contract.id}:read-file`),
    true,
    `STRUCTURED_ASK_FILE_RUNNER must accept adapter ${contract.id}`,
  );
}

process.stdout.write(
  `validate-adapter-mirrors: ${webContracts.length} adapter contract(s) aligned\n`,
);
