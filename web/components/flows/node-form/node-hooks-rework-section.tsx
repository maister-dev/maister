"use client";

import type {
  NodeDef,
  NodeRecord,
  NodeSideFormLabels,
} from "@/components/flows/node-form/node-form-types";
import type { CapabilityOption } from "@/lib/flows/editor/reference-sources";
import type { ReactElement } from "react";

import { ARTIFACT_KINDS, manifestSupportsPolicies } from "@/lib/config.schema";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { MultiSelectField } from "@/components/flows/node-form/multi-select-field";
import { SECTION_CLS } from "@/components/flows/node-form/node-form-types";
import {
  addNodeOutputProduce,
  asRec,
  removeNodeOutputProduce,
  setNodeHooks,
  setNodeOutputChangesPaths,
  setNodeOutputChangesRequired,
  setNodeOutputProducesAt,
  setNodeOutputRepair,
  setNodeRework,
  setNodeSessionPolicy,
  str,
  strList,
  toNodeRecord,
} from "@/components/flows/node-form/node-patch-helpers";
import { StringListField } from "@/components/flows/node-form/string-list-field";

const WORKSPACE_POLICY_OPTIONS: CapabilityOption[] = [
  { value: "keep", label: "keep" },
  { value: "rewind-to-node-checkpoint", label: "rewind-to-node-checkpoint" },
  { value: "fresh-attempt", label: "fresh-attempt" },
];

export function NodeHooksSubSection({
  node,
  labels,
  readOnly,
  emit,
}: {
  node: NodeDef;
  labels: NodeSideFormLabels;
  readOnly: boolean;
  emit: (next: NodeDef) => void;
}): ReactElement {
  const settings = asRec(toNodeRecord(node).settings);
  const hooks = asRec(settings.hooks);

  return (
    <div className="grid gap-2" data-testid="node-hooks">
      <h4 className={SECTION_CLS}>{labels.hooks.title}</h4>
      <TextField
        label={labels.hooks.repetitionMax}
        readOnly={readOnly}
        size="sm"
        testId="node-hooks-repetition-max"
        type="number"
        value={str(asRec(hooks.repetition).max)}
        onChange={(v) =>
          emit(
            setNodeHooks(node, {
              repetition: v === "" ? undefined : { max: Number(v) },
            }),
          )
        }
      />
      <TextField
        label={labels.hooks.noProgressMaxTurns}
        readOnly={readOnly}
        size="sm"
        testId="node-hooks-no-progress-max-turns"
        type="number"
        value={str(asRec(hooks.noProgress).maxTurns)}
        onChange={(v) =>
          emit(
            setNodeHooks(node, {
              noProgress: v === "" ? undefined : { maxTurns: Number(v) },
            }),
          )
        }
      />
      <StringListField
        label={labels.hooks.pathGuardAllowedPaths}
        labels={labels.stringList}
        readOnly={readOnly}
        testid="node-hooks-path-guard-allowed-paths"
        values={strList(asRec(hooks.pathGuard).allowedPaths)}
        onChange={(next) =>
          emit(
            setNodeHooks(node, {
              pathGuard: next.length ? { allowedPaths: next } : undefined,
            }),
          )
        }
      />
      <CheckboxField
        disabled={readOnly}
        isSelected={Boolean(hooks.disabled)}
        testId="node-hooks-disabled"
        onChange={(nextValue) =>
          emit(
            setNodeHooks(node, {
              disabled: nextValue ? true : undefined,
            }),
          )
        }
      >
        {labels.hooks.disabled}
      </CheckboxField>
      <p className="font-mono text-[10px] text-mute">{labels.hooks.hint}</p>
    </div>
  );
}

export function NodeReworkSection({
  node,
  type,
  engineMin,
  supportsRepair318,
  labels,
  readOnly,
  emit,
}: {
  node: NodeDef;
  type: string;
  engineMin?: string;
  supportsRepair318: boolean;
  labels: NodeSideFormLabels;
  readOnly: boolean;
  emit: (next: NodeDef) => void;
}): ReactElement {
  const n = toNodeRecord(node);
  const rework = asRec(n.rework);
  const policyReadOnly = readOnly || !manifestSupportsPolicies(engineMin);

  return (
    <section className="grid gap-2">
      <h3 className={SECTION_CLS}>{labels.rework}</h3>
      <StringListField
        label={labels.reworkAllowedTargets}
        labels={labels.stringList}
        readOnly={readOnly}
        testid="node-rework-allowed-targets"
        values={strList(rework.allowedTargets)}
        onChange={(next) =>
          emit(
            setNodeRework(node, {
              allowedTargets: next,
              workspacePolicies: (rework.workspacePolicies as
                string[] | undefined) ?? ["keep"],
              maxLoops: (rework.maxLoops as number | undefined) ?? 1,
            }),
          )
        }
      />
      <TextField
        label={labels.reworkMaxLoops}
        readOnly={readOnly}
        size="sm"
        testId="node-rework-max-loops"
        type="number"
        value={str(rework.maxLoops)}
        onChange={(v) =>
          emit(
            setNodeRework(node, {
              maxLoops: v === "" ? undefined : Number(v),
            }),
          )
        }
      />
      <MultiSelectField
        label={labels.reworkWorkspacePolicies}
        labels={labels.multiSelect}
        mode="fixed"
        options={WORKSPACE_POLICY_OPTIONS}
        readOnly={readOnly}
        testid="node-rework-workspace-policies"
        values={strList(rework.workspacePolicies)}
        onChange={(next) =>
          emit(
            setNodeRework(node, {
              workspacePolicies: next,
              allowedTargets:
                (rework.allowedTargets as string[] | undefined) ?? [],
              maxLoops: (rework.maxLoops as number | undefined) ?? 1,
            }),
          )
        }
      />
      <TextField
        label={labels.reworkCommentsVar}
        readOnly={readOnly}
        size="sm"
        testId="node-rework-comments-var"
        value={str(rework.commentsVar)}
        onChange={(v) =>
          emit(setNodeRework(node, { commentsVar: v || undefined }))
        }
      />
      <SelectField
        disabled={policyReadOnly}
        label={labels.reworkSessionPolicy ?? "Rework session policy"}
        options={[
          { value: "", label: labels.optionUnset ?? "—" },
          { value: "resume", label: labels.optionResume ?? "resume" },
          {
            value: "new_session",
            label: labels.optionNewSession ?? "new_session",
          },
        ]}
        size="sm"
        testId="node-rework-session-policy"
        value={str(rework.session_policy)}
        onChange={(v) =>
          emit(setNodeRework(node, { session_policy: v || undefined }))
        }
      />
      {(type === "human" && supportsRepair318) ||
      rework.allow_session_override === true ? (
        <CheckboxField
          disabled={readOnly || !supportsRepair318}
          isSelected={rework.allow_session_override === true}
          testId="node-rework-allow-session-override"
          onChange={(checked) =>
            emit(
              setNodeRework(node, {
                allow_session_override: checked ? true : undefined,
              }),
            )
          }
        >
          {labels.reworkAllowSessionOverride ?? "Allow reviewer session override"}
        </CheckboxField>
      ) : null}
      {type === "ai_coding" ? (
        <SelectField
          disabled={policyReadOnly}
          label={labels.nodeSessionPolicy ?? "Node session policy"}
          options={[
            { value: "", label: labels.optionUnset ?? "—" },
            { value: "resume", label: labels.optionResume ?? "resume" },
            {
              value: "new_session",
              label: labels.optionNewSession ?? "new_session",
            },
          ]}
          size="sm"
          testId="node-session-policy"
          value={str(n.session_policy)}
          onChange={(v) => emit(setNodeSessionPolicy(node, v))}
        />
      ) : null}
    </section>
  );
}

export function NodeOutputRepairSubSection({
  node,
  supportsRepair318,
  labels,
  readOnly,
  emit,
}: {
  node: NodeDef;
  supportsRepair318: boolean;
  labels: NodeSideFormLabels;
  readOnly: boolean;
  emit: (next: NodeDef) => void;
}): ReactElement {
  const output = asRec(toNodeRecord(node).output);
  const repair = asRec(output.repair);
  const changes = asRec(output.changes);
  const produces = Array.isArray(output.produces)
    ? (output.produces as NodeRecord[])
    : [];

  return (
    <div className="mt-1 grid gap-2 border-t border-line pt-2">
      <h4 className="font-mono text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-2">
        {labels.outputRepair ?? "Output repair (3.18+)"}
      </h4>
      <SelectField
        disabled={readOnly}
        label={labels.outputRepairMode ?? "Repair mode"}
        options={[
          { value: "", label: labels.optionUnset ?? "—" },
          {
            value: "enabled",
            label: labels.optionRepairEnabled ?? "enabled",
          },
          {
            value: "disabled",
            label: labels.optionRepairDisabled ?? "disabled",
          },
        ]}
        size="sm"
        testId="node-output-repair-enabled"
        value={
          repair.enabled === true
            ? "enabled"
            : repair.enabled === false
              ? "disabled"
              : ""
        }
        onChange={(v) =>
          emit(
            setNodeOutputRepair(node, {
              enabled:
                v === "enabled" ? true : v === "disabled" ? false : undefined,
            }),
          )
        }
      />
      {repair.enabled === true ? (
        <div className="grid gap-2">
          <TextField
            label={labels.outputRepairMaxTurns ?? "Max repair turns (1–5)"}
            max={5}
            min={1}
            readOnly={readOnly}
            size="sm"
            step={1}
            testId="node-output-repair-max-turns"
            type="number"
            value={str(repair.max_turns)}
            onChange={(v) => {
              const parsed = Number(v);

              emit(
                setNodeOutputRepair(node, {
                  max_turns:
                    v === "" || !Number.isFinite(parsed) ? undefined : parsed,
                }),
              );
            }}
          />
          <SelectField
            disabled={readOnly}
            label={
              labels.outputRepairOnSessionUnavailable ??
              "On session unavailable"
            }
            options={[
              { value: "", label: labels.optionUnset ?? "—" },
              {
                value: "fail",
                label: labels.optionSessionUnavailableFail ?? "fail",
              },
              {
                value: "new_session",
                label:
                  labels.optionSessionUnavailableNewSession ?? "new_session",
              },
            ]}
            size="sm"
            testId="node-output-repair-on-session-unavailable"
            value={str(repair.on_session_unavailable)}
            onChange={(v) =>
              emit(
                setNodeOutputRepair(node, {
                  on_session_unavailable: v || undefined,
                }),
              )
            }
          />
          <SelectField
            disabled={readOnly}
            label={labels.outputRepairOnExhaustion ?? "On exhaustion"}
            options={[
              { value: "", label: labels.optionUnset ?? "—" },
              {
                value: "fail",
                label: labels.optionExhaustionFail ?? "fail",
              },
              {
                value: "on_mismatch",
                label: labels.optionExhaustionOnMismatch ?? "on_mismatch",
              },
            ]}
            size="sm"
            testId="node-output-repair-on-exhaustion"
            value={str(repair.on_exhaustion)}
            onChange={(v) =>
              emit(setNodeOutputRepair(node, { on_exhaustion: v || undefined }))
            }
          />
        </div>
      ) : null}
      <CheckboxField
        disabled={readOnly}
        isSelected={changes.required === true}
        testId="node-output-changes-required"
        onChange={(required) =>
          emit(setNodeOutputChangesRequired(node, required))
        }
      >
        {labels.outputChangesRequired ?? "Require repository changes"}
      </CheckboxField>
      {changes.required === true ? (
        <StringListField
          label={labels.outputChangesPaths ?? "Required change paths (globs)"}
          labels={labels.stringList}
          readOnly={readOnly}
          testid="node-output-changes-paths"
          values={strList(changes.paths)}
          onChange={(paths) => emit(setNodeOutputChangesPaths(node, paths))}
        />
      ) : null}

      {supportsRepair318 ? (
        <div
          className="grid gap-2 border-t border-line pt-2"
          data-testid="node-output-produces"
        >
          <div className="flex items-center justify-between gap-2">
            <span className={FIELD_LABEL_CLASS}>
              {labels.outputProduces ?? "Declared file outputs"}
            </span>
            {!readOnly ? (
              <Button
                data-testid="node-output-produces-add"
                size="sm"
                type="button"
                variant="secondary"
                onClick={() => emit(addNodeOutputProduce(node))}
              >
                {labels.outputProducesAdd ?? "Add file"}
              </Button>
            ) : null}
          </div>
          {produces.map((item, idx) => (
            <div
              key={`produce:${idx}`}
              className="grid gap-1.5 rounded border border-line bg-ivory p-2"
              data-testid={`node-output-produce-${idx}`}
            >
              <TextField
                label={labels.outputProducesId ?? "Artifact ID"}
                readOnly={readOnly}
                size="sm"
                testId={`node-output-produce-${idx}-id`}
                value={str(item.id)}
                onChange={(v) =>
                  emit(setNodeOutputProducesAt(node, idx, { id: v }))
                }
              />
              <SelectField
                disabled={readOnly}
                label={labels.outputProducesKind ?? "Kind"}
                options={(() => {
                  const currentKind = str(item.kind);
                  const base = ARTIFACT_KINDS.map((kind) => ({
                    value: kind,
                    label: kind,
                  }));

                  return currentKind &&
                    !(ARTIFACT_KINDS as readonly string[]).includes(currentKind)
                    ? [{ value: currentKind, label: currentKind }, ...base]
                    : base;
                })()}
                size="sm"
                testId={`node-output-produce-${idx}-kind`}
                value={str(item.kind) || "generic_file"}
                onChange={(v) =>
                  emit(setNodeOutputProducesAt(node, idx, { kind: v }))
                }
              />
              <TextField
                label={labels.outputProducesPath ?? "Logical path"}
                readOnly={readOnly}
                size="sm"
                testId={`node-output-produce-${idx}-path`}
                value={str(item.path)}
                onChange={(v) =>
                  emit(setNodeOutputProducesAt(node, idx, { path: v }))
                }
              />
              <CheckboxField
                disabled={readOnly}
                isSelected={item.allow_empty !== false}
                testId={`node-output-produce-${idx}-allow-empty`}
                onChange={(checked) =>
                  emit(
                    setNodeOutputProducesAt(node, idx, {
                      allow_empty: checked ? undefined : false,
                    }),
                  )
                }
              >
                {labels.outputProducesAllowEmpty ?? "Allow empty file"}
              </CheckboxField>
              <StringListField
                label={
                  labels.outputProducesRequiredSections ??
                  "Required Markdown sections"
                }
                labels={labels.stringList}
                readOnly={readOnly}
                testid={`node-output-produce-${idx}-required-sections`}
                values={strList(item.required_sections)}
                onChange={(next) =>
                  emit(
                    setNodeOutputProducesAt(node, idx, {
                      required_sections: next,
                    }),
                  )
                }
              />
              {!readOnly ? (
                <Button
                  data-testid={`node-output-produce-${idx}-remove`}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => emit(removeNodeOutputProduce(node, idx))}
                >
                  {labels.outputProducesRemove ?? "Remove file"}
                </Button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
