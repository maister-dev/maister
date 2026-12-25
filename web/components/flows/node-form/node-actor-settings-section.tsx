"use client";

import type {
  ActorSourceSets,
  NodeDef,
  NodeSideFormLabels,
} from "@/components/flows/node-form/node-form-types";
import type { SchemaRefFile } from "@/components/flows/node-form/schema-ref-field";
import type {
  CapabilityOption,
  ReferenceSourceGroup,
} from "@/lib/flows/editor/reference-sources";
import type { ReactElement } from "react";

import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField } from "@/components/ui/text-field";
import { McpSelect } from "@/components/mcp/mcp-select";
import { NodeConsensusSection } from "@/components/flows/node-form/node-consensus-section";
import { SECTION_CLS } from "@/components/flows/node-form/node-form-types";
import { NodeHooksSubSection } from "@/components/flows/node-form/node-hooks-rework-section";
import {
  asRec,
  isActorSourceKind,
  nodeActorSourceRec,
  nodeRunnerIsInlineObject,
  setNodeActorSource,
  setNodeBudget,
  setNodeDelegation,
  setNodeEnforcement,
  setNodeSession,
  setNodeSetting,
  sourceDeclaredKindFor,
  sourceValueFor,
  str,
  strList,
  toNodeRecord,
  unknownSourceKindFor,
} from "@/components/flows/node-form/node-patch-helpers";
import { NodeTargetField } from "@/components/flows/node-form/node-target-field";
import { ReferenceCombobox } from "@/components/flows/node-form/reference-combobox";
import { SchemaRefField } from "@/components/flows/node-form/schema-ref-field";
import { StringListField } from "@/components/flows/node-form/string-list-field";
import { resolveFreeTextSourceKind } from "@/lib/flows/editor/reference-sources";

const BUDGET_FIELDS = [
  {
    key: "max_tokens",
    label: "budgetMaxTokens",
    testid: "node-delegation-budget-max-tokens",
  },
  {
    key: "wall_clock_minutes",
    label: "budgetWallClockMinutes",
    testid: "node-delegation-budget-wall-clock-minutes",
  },
  {
    key: "max_child_runs",
    label: "budgetMaxChildRuns",
    testid: "node-delegation-budget-max-child-runs",
  },
  {
    key: "consecutive_failures",
    label: "budgetConsecutiveFailures",
    testid: "node-delegation-budget-consecutive-failures",
  },
] as const;

export function NodeActorSettingsSection({
  node,
  type,
  labels,
  participantSources,
  sourceSets,
  sessionNames,
  schemaFiles,
  mcpOptions,
  readOnly,
  emit,
  onWriteSchemaFile,
}: {
  node: NodeDef;
  type: string;
  labels: NodeSideFormLabels;
  participantSources: ReferenceSourceGroup[];
  sourceSets: ActorSourceSets;
  sessionNames: string[];
  schemaFiles?: SchemaRefFile[];
  mcpOptions?: CapabilityOption[];
  readOnly: boolean;
  emit: (next: NodeDef) => void;
  onWriteSchemaFile?: (path: string, content: string) => void;
}): ReactElement {
  const n = toNodeRecord(node);
  const settings = asRec(n.settings);
  const delegation = asRec(settings.delegation);
  const budget = asRec(delegation.budget);
  const currentSession = str(n.session);
  const sessionOptions = Array.from(
    new Set([...(currentSession ? [currentSession] : []), ...sessionNames]),
  );
  const isCommandType = type === "cli" || type === "check";
  const isConsensusType = type === "consensus";
  const actorSource = nodeActorSourceRec(settings);

  return (
    <section className="grid gap-2">
      <h3 className={SECTION_CLS}>{labels.settings}</h3>
      {type === "ai_coding" || type === "judge" || type === "orchestrator" ? (
        <>
          <ReferenceCombobox
            asAgentLabel={labels.consensus.asAgent}
            asRunnerLabel={labels.consensus.asRunner}
            emptyHint={labels.consensus.sourceEmptyHint}
            groups={participantSources}
            label={labels.runner}
            placeholder={labels.consensus.sourcePlaceholder}
            readOnly={readOnly}
            testid="node-runner-source"
            unknownKind={unknownSourceKindFor(
              sourceValueFor(actorSource),
              sourceDeclaredKindFor(actorSource),
              sourceSets,
            )}
            value={sourceValueFor(actorSource)}
            onInputValue={(value) =>
              emit(
                setNodeActorSource(
                  node,
                  resolveFreeTextSourceKind(value, sourceSets),
                  value,
                ),
              )
            }
            onSelect={(value, kind) => {
              if (!isActorSourceKind(kind)) return;
              emit(setNodeActorSource(node, kind, value));
            }}
            onUnknownKindChange={(kind) =>
              emit(setNodeActorSource(node, kind, sourceValueFor(actorSource)))
            }
          />
          {nodeRunnerIsInlineObject(settings) ? (
            <p
              className="font-mono text-[10px] text-mute"
              data-testid="node-runner-inline-hint"
            >
              {labels.runnerInline}
            </p>
          ) : null}
          <NodeTargetField
            label={labels.session}
            noneLabel={labels.sessionDefault}
            options={sessionOptions}
            readOnly={readOnly}
            testid="node-session"
            value={currentSession}
            onChange={(v) => emit(setNodeSession(node, v))}
          />
          <NodeTargetField
            label={labels.thinkingEffort}
            options={["low", "medium", "high"]}
            readOnly={readOnly}
            testid="node-thinking-effort"
            value={str(settings.thinkingEffort)}
            onChange={(v) =>
              emit(setNodeSetting(node, "thinkingEffort", v || undefined))
            }
          />
          <NodeTargetField
            label={labels.permissionMode}
            options={["ask", "allow", "deny"]}
            readOnly={readOnly}
            testid="node-permission-mode"
            value={str(settings.permissionMode)}
            onChange={(v) =>
              emit(setNodeSetting(node, "permissionMode", v || undefined))
            }
          />
          <StringListField
            label={labels.restrictions}
            labels={labels.stringList}
            readOnly={readOnly}
            testid="node-restrictions"
            values={strList(settings.restrictions)}
            onChange={(next) =>
              emit(
                setNodeSetting(
                  node,
                  "restrictions",
                  next.length ? next : undefined,
                ),
              )
            }
          />
          <McpSelect
            allowFreeAdd
            label={labels.mcps}
            labels={labels.multiSelect}
            options={(mcpOptions ?? []).map((o) => ({
              value: o.value,
              label: o.label,
            }))}
            readOnly={readOnly}
            testid="node-mcps"
            values={strList(settings.mcps)}
            onChange={(next) =>
              emit(setNodeSetting(node, "mcps", next.length ? next : undefined))
            }
          />
          <div className="grid gap-2">
            <h4 className={SECTION_CLS}>{labels.enforcement.title}</h4>
            {(
              [
                "mcps",
                "tools",
                "restrictions",
                "permissionMode",
                "workspaceAccess",
                "hooks",
              ] as const
            ).map((cls) => (
              <NodeTargetField
                key={cls}
                label={labels.enforcement[cls]}
                options={["strict", "instruct", "off"]}
                readOnly={readOnly}
                testid={`node-enforcement-${cls}`}
                value={str(asRec(settings.enforcement)[cls])}
                onChange={(v) => emit(setNodeEnforcement(node, cls, v))}
              />
            ))}
          </div>
          <NodeHooksSubSection
            emit={emit}
            labels={labels}
            node={node}
            readOnly={readOnly}
          />
        </>
      ) : null}
      {type === "ai_coding" || type === "orchestrator" ? (
        <NodeTargetField
          label={labels.workspaceAccess}
          options={["read", "write", "none"]}
          readOnly={readOnly}
          testid="node-workspace-access"
          value={str(settings.workspaceAccess)}
          onChange={(v) =>
            emit(setNodeSetting(node, "workspaceAccess", v || undefined))
          }
        />
      ) : null}
      {type === "orchestrator" ? (
        <div className="grid gap-2" data-testid="node-delegation">
          <h4 className={SECTION_CLS}>{labels.delegation}</h4>
          <p
            className="m-0 font-mono text-[10px] leading-[1.4] text-mute"
            data-testid="node-delegation-advisory"
          >
            {labels.delegationAdvisory}
          </p>
          <TextField
            label={labels.maxFanout}
            readOnly={readOnly}
            size="sm"
            testId="node-delegation-max-fanout"
            type="number"
            value={str(delegation.max_fanout)}
            onChange={(v) =>
              emit(
                setNodeDelegation(node, {
                  max_fanout: v === "" ? undefined : Number(v),
                }),
              )
            }
          />
          <TextField
            label={labels.maxDepth}
            readOnly={readOnly}
            size="sm"
            testId="node-delegation-max-depth"
            type="number"
            value={str(delegation.max_depth)}
            onChange={(v) =>
              emit(
                setNodeDelegation(node, {
                  max_depth: v === "" ? undefined : Number(v),
                }),
              )
            }
          />
          <TextField
            label={labels.maxActiveChildren}
            readOnly={readOnly}
            size="sm"
            testId="node-delegation-max-active-children"
            type="number"
            value={str(delegation.max_active_children)}
            onChange={(v) =>
              emit(
                setNodeDelegation(node, {
                  max_active_children: v === "" ? undefined : Number(v),
                }),
              )
            }
          />
          <h4 className={SECTION_CLS}>{labels.budget}</h4>
          <p
            className="m-0 font-mono text-[10px] leading-[1.4] text-mute"
            data-testid="node-delegation-budget-hint"
          >
            {labels.budgetHint}
          </p>
          {BUDGET_FIELDS.map((field) => (
            <TextField
              key={field.key}
              label={labels[field.label]}
              readOnly={readOnly}
              size="sm"
              testId={field.testid}
              type="number"
              value={str(budget[field.key])}
              onChange={(v) =>
                emit(
                  setNodeBudget(node, {
                    [field.key]: v === "" ? undefined : Number(v),
                  }),
                )
              }
            />
          ))}
        </div>
      ) : null}
      {type === "form" ? (
        <SchemaRefField
          label={labels.formSchema}
          labels={labels.schemaRef}
          purpose="hitl"
          readOnly={readOnly}
          schemaFiles={schemaFiles}
          testid="node-form-schema"
          value={str(settings.form_schema)}
          onChange={(v) => emit(setNodeSetting(node, "form_schema", v))}
          onWriteSchemaFile={onWriteSchemaFile}
        />
      ) : null}
      {isCommandType ? (
        <>
          <TextField
            label={labels.timeoutMs}
            readOnly={readOnly}
            size="sm"
            testId="node-timeout-ms"
            type="number"
            value={str(settings.timeoutMs)}
            onChange={(v) =>
              emit(
                setNodeSetting(
                  node,
                  "timeoutMs",
                  v === "" ? undefined : Number(v),
                ),
              )
            }
          />
          <p
            className="font-mono text-[10px] text-mute"
            data-testid="node-timeout-ms-hint"
          >
            {labels.timeoutMsHint}
          </p>
          <NodeTargetField
            label={labels.environmentPolicy}
            options={["inherit", "clean", "whitelist"]}
            readOnly={readOnly}
            testid="node-environment-policy"
            value={str(settings.environmentPolicy)}
            onChange={(v) =>
              emit(setNodeSetting(node, "environmentPolicy", v || undefined))
            }
          />
          <NodeTargetField
            label={labels.failureClass}
            options={["blocking", "advisory", "retryable"]}
            readOnly={readOnly}
            testid="node-failure-class"
            value={str(settings.failureClass)}
            onChange={(v) =>
              emit(setNodeSetting(node, "failureClass", v || undefined))
            }
          />
        </>
      ) : null}
      {isConsensusType ? (
        <NodeConsensusSection
          emit={emit}
          labels={labels}
          node={node}
          participantSources={participantSources}
          readOnly={readOnly}
          sourceSets={sourceSets}
        />
      ) : null}
      {type === "human" ? (
        <>
          <StringListField
            label={labels.decisions}
            labels={labels.stringList}
            readOnly={readOnly}
            testid="node-decisions"
            values={strList(settings.decisions)}
            onChange={(next) =>
              emit(
                setNodeSetting(node, "decisions", next.length ? next : undefined),
              )
            }
          />
          <NodeTargetField
            label={labels.criticality}
            options={["low", "medium", "high", "critical"]}
            readOnly={readOnly}
            testid="node-criticality"
            value={str(settings.criticality)}
            onChange={(v) =>
              emit(setNodeSetting(node, "criticality", v || undefined))
            }
          />
          <StringListField
            label={labels.roles}
            labels={labels.stringList}
            readOnly={readOnly}
            testid="node-roles"
            values={strList(settings.roles)}
            onChange={(next) =>
              emit(setNodeSetting(node, "roles", next.length ? next : undefined))
            }
          />
          <StringListField
            label={labels.assignees}
            labels={labels.stringList}
            readOnly={readOnly}
            testid="node-assignees"
            values={strList(settings.assignees)}
            onChange={(next) =>
              emit(
                setNodeSetting(node, "assignees", next.length ? next : undefined),
              )
            }
          />
          <CheckboxField
            disabled={readOnly}
            isSelected={Boolean(settings.allowTakeover)}
            testId="node-allow-takeover"
            onChange={(nextValue) =>
              emit(setNodeSetting(node, "allowTakeover", nextValue))
            }
          >
            {labels.allowTakeover}
          </CheckboxField>
        </>
      ) : null}
    </section>
  );
}
