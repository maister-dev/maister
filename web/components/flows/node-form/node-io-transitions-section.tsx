"use client";

import type { GateDraft } from "@/components/flows/node-form/gate-form";
import type {
  NodeDef,
  NodeSideFormLabels,
} from "@/components/flows/node-form/node-form-types";
import type { SchemaRefFile } from "@/components/flows/node-form/schema-ref-field";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type {
  TemplateVariableEntry,
  TemplateVariableUsageWarning,
} from "@/lib/flows/editor/template-variable-catalog";
import type { TransitionTarget } from "@/lib/flows/graph/transition-target";
import type { ReactElement } from "react";

import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { FIELD_LABEL_CLASS, fieldRecipe } from "@/components/ui/primitives";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { CapabilityComposer } from "@/components/capabilities/capability-composer";
import { GateForm } from "@/components/flows/node-form/gate-form";
import { SECTION_CLS } from "@/components/flows/node-form/node-form-types";
import { NodeOutputRepairSubSection } from "@/components/flows/node-form/node-hooks-rework-section";
import {
  addNodeTransitionRow,
  asRec,
  patchNodeRecord,
  removeNodeGateAt,
  removeNodeTransitionRow,
  setNodeAction,
  setNodeGate,
  setNodeOutputResult,
  setNodeTransitionRow,
  shouldShowOutputRepairControls,
  str,
  toNodeRecord,
} from "@/components/flows/node-form/node-patch-helpers";
import { SchemaRefField } from "@/components/flows/node-form/schema-ref-field";

const COMPOSER_FIELD_CLS = fieldRecipe({
  className: "min-h-[90px] overflow-y-auto",
  multiline: true,
  size: "sm",
});

export function NodeActionSection({
  node,
  type,
  labels,
  promptCatalog,
  promptAdapter,
  promptVariableCatalog,
  promptVariableWarnings,
  readOnly,
  emit,
}: {
  node: NodeDef;
  type: string;
  labels: NodeSideFormLabels;
  promptCatalog?: ProjectCapabilityCatalogEntry[];
  promptAdapter?: AdapterId;
  promptVariableCatalog?: readonly TemplateVariableEntry[];
  promptVariableWarnings?: readonly TemplateVariableUsageWarning[];
  readOnly: boolean;
  emit: (next: NodeDef) => void;
}): ReactElement {
  const n = toNodeRecord(node);
  const action = asRec(n.action);
  const isPromptType =
    type === "ai_coding" || type === "judge" || type === "orchestrator";
  const isConsensusType = type === "consensus";
  const isCommandType = type === "cli" || type === "check";

  return (
    <section className="grid gap-2">
      <h3 className={SECTION_CLS}>{labels.action}</h3>
      {isPromptType && promptCatalog ? (
        <div className="grid gap-1">
          <span className={FIELD_LABEL_CLASS}>{labels.prompt}</span>
          <CapabilityComposer
            agent={promptAdapter ?? "claude"}
            ariaLabel={labels.prompt}
            catalog={promptCatalog}
            className={COMPOSER_FIELD_CLS}
            disabled={readOnly}
            labels={{
              placeholder: labels.promptComposer.placeholder,
              unsupportedBadge: labels.promptComposer.unsupported,
              variableButton: labels.promptComposer.variableButton,
              variableConditionalBadge: labels.promptComposer.variableConditional,
              variableWarning: labels.promptComposer.variableWarning,
            }}
            testId="node-action-prompt"
            value={str(action.prompt)}
            variableCatalog={promptVariableCatalog}
            variableWarnings={promptVariableWarnings}
            onChange={(v) => emit(setNodeAction(node, "prompt", v))}
          />
        </div>
      ) : isPromptType ? (
        <TextareaField
          label={labels.prompt}
          readOnly={readOnly}
          size="sm"
          spellCheck={false}
          testId="node-action-prompt"
          value={str(action.prompt)}
          onChange={(nextValue) =>
            emit(setNodeAction(node, "prompt", nextValue))
          }
        />
      ) : null}
      {isConsensusType ? (
        <TextareaField
          label={labels.prompt}
          readOnly={readOnly}
          size="sm"
          spellCheck={false}
          testId="node-consensus-prompt"
          value={str(n.prompt)}
          onChange={(nextValue) =>
            emit(patchNodeRecord(node, (rec) => ({ ...rec, prompt: nextValue })))
          }
        />
      ) : null}
      {isCommandType ? (
        <TextField
          label={labels.command}
          readOnly={readOnly}
          size="sm"
          testId="node-action-command"
          value={str(action.command)}
          onChange={(v) => emit(setNodeAction(node, "command", v))}
        />
      ) : null}
    </section>
  );
}

export function NodeGatesSection({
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
  const gates =
    (asRec(toNodeRecord(node).pre_finish).gates as GateDraft[] | undefined) ??
    [];

  return (
    <section className="grid gap-2">
      <h3 className={SECTION_CLS}>{labels.gates}</h3>
      {gates.length === 0 ? (
        <p className="font-mono text-[10px] text-mute">{labels.noGates}</p>
      ) : (
        gates.map((gate, index) => (
          <GateForm
            key={gate.id}
            gate={gate}
            labels={labels.gate}
            readOnly={readOnly}
            onChange={(next) => emit(setNodeGate(node, index, next))}
            onRemove={() => emit(removeNodeGateAt(node, index))}
          />
        ))
      )}
    </section>
  );
}

export function NodeTransitionsSection({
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
  const transitions = asRec(toNodeRecord(node).transitions) as Record<
    string,
    TransitionTarget
  >;
  const transitionRows = Object.entries(transitions);

  return (
    <section className="grid gap-2">
      <div className="flex items-center justify-between">
        <h3 className={SECTION_CLS}>{labels.transitions}</h3>
        {readOnly ? null : (
          <Button
            data-testid="add-transition"
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => emit(addNodeTransitionRow(node))}
          >
            {labels.addTransition}
          </Button>
        )}
      </div>
      <div className="grid gap-2" data-testid="node-transitions">
        {transitionRows.length === 0 ? (
          <p className="font-mono text-[10px] text-mute">
            {labels.noTransitions}
          </p>
        ) : (
          transitionRows.map(([outcome, target], index) => (
            <div
              key={`${index}:${outcome}`}
              className="grid grid-cols-[1fr_1fr_auto] items-end gap-2"
            >
              <TextField
                label={labels.transitionOutcome}
                readOnly={readOnly}
                size="sm"
                testId={`transition-outcome-${index}`}
                value={outcome}
                onChange={(nextValue) =>
                  emit(setNodeTransitionRow(node, index, nextValue, target))
                }
              />
              <TextField
                label={labels.transitionTarget}
                readOnly={readOnly || typeof target !== "string"}
                size="sm"
                testId={`transition-target-${index}`}
                value={
                  typeof target === "string" ? target : JSON.stringify(target)
                }
                onChange={(nextValue) =>
                  emit(setNodeTransitionRow(node, index, outcome, nextValue))
                }
              />
              {readOnly ? null : (
                <Button
                  data-testid={`transition-remove-${index}`}
                  size="sm"
                  type="button"
                  variant="secondary"
                  onClick={() => emit(removeNodeTransitionRow(node, index))}
                >
                  {labels.removeTransition}
                </Button>
              )}
            </div>
          ))
        )}
      </div>
    </section>
  );
}

export function NodeOutputSection({
  node,
  engineMin,
  supportsRepair318,
  labels,
  schemaFiles,
  readOnly,
  emit,
  onWriteSchemaFile,
}: {
  node: NodeDef;
  engineMin?: string;
  supportsRepair318: boolean;
  labels: NodeSideFormLabels;
  schemaFiles?: SchemaRefFile[];
  readOnly: boolean;
  emit: (next: NodeDef) => void;
  onWriteSchemaFile?: (path: string, content: string) => void;
}): ReactElement {
  const result = asRec(asRec(toNodeRecord(node).output).result);

  return (
    <section className="grid gap-2">
      <h3 className={SECTION_CLS}>{labels.output}</h3>
      <SchemaRefField
        label={labels.outputSchema}
        labels={labels.schemaRef}
        purpose="output"
        readOnly={readOnly}
        schemaFiles={schemaFiles}
        testid="node-output-schema"
        value={str(result.schema)}
        onChange={(v) => emit(setNodeOutputResult(node, { schema: v }))}
        onWriteSchemaFile={onWriteSchemaFile}
      />
      <CheckboxField
        disabled={readOnly}
        isSelected={Boolean(result.required)}
        testId="node-output-required"
        onChange={(nextValue) =>
          emit(setNodeOutputResult(node, { required: nextValue }))
        }
      >
        {labels.outputRequired}
      </CheckboxField>
      {shouldShowOutputRepairControls(node, engineMin)
        ? NodeOutputRepairSubSection({
            emit,
            labels,
            node,
            readOnly: readOnly || !supportsRepair318,
            supportsRepair318,
          })
        : null}
    </section>
  );
}
