"use client";

import type {
  ConsensusFormLabels,
  DecideFormLabels,
  HooksFormLabels,
  NodeDef,
  NodePresentationStyle,
  NodeSideFormLabels,
} from "@/components/flows/node-form/node-form-types";
import type { SchemaRefFile } from "@/components/flows/node-form/schema-ref-field";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { ProjectCapabilityCatalogEntry } from "@/lib/capabilities/project-catalog";
import type {
  CapabilityOption,
  ReferenceSourceGroup,
} from "@/lib/flows/editor/reference-sources";
import type {
  TemplateVariableEntry,
  TemplateVariableUsageWarning,
} from "@/lib/flows/editor/template-variable-catalog";
import type { ReactElement } from "react";

import { NodeActorSettingsSection } from "@/components/flows/node-form/node-actor-settings-section";
import { NodeDecideSection } from "@/components/flows/node-form/node-decide-section";
import { NodeReworkSection } from "@/components/flows/node-form/node-hooks-rework-section";
import {
  NodeActionSection,
  NodeGatesSection,
  NodeOutputSection,
  NodeTransitionsSection,
} from "@/components/flows/node-form/node-io-transitions-section";
import {
  buildKnownSourceSets,
  createNodeEmitter,
  str,
  toNodeRecord,
} from "@/components/flows/node-form/node-patch-helpers";
import { NodePresentationSection } from "@/components/flows/node-form/node-presentation-section";
import { WaitFields } from "@/components/flows/node-form/wait-fields";
import {
  isAiOutputNodeType,
  manifestSupportsOutputRepair,
} from "@/lib/flows/graph/output-repair";

export type {
  ConsensusFormLabels,
  DecideFormLabels,
  HooksFormLabels,
  NodePresentationStyle,
  NodeSideFormLabels,
};

export function NodeSideForm({
  node,
  labels,
  participantSources = [],
  sessionNames = [],
  engineMin,
  schemaFiles,
  promptCatalog,
  promptAdapter,
  promptVariableCatalog,
  promptVariableWarnings,
  mcpOptions,
  presentation,
  readOnly = false,
  waitTargets = [],
  onChange,
  onWriteSchemaFile,
  onPresentationChange,
}: {
  node: NodeDef | null;
  labels: NodeSideFormLabels;
  participantSources?: ReferenceSourceGroup[];
  sessionNames?: string[];
  engineMin?: string;
  schemaFiles?: SchemaRefFile[];
  promptCatalog?: ProjectCapabilityCatalogEntry[];
  promptAdapter?: AdapterId;
  promptVariableCatalog?: readonly TemplateVariableEntry[];
  promptVariableWarnings?: readonly TemplateVariableUsageWarning[];
  mcpOptions?: CapabilityOption[];
  presentation?: NodePresentationStyle;
  readOnly?: boolean;
  waitTargets?: readonly string[];
  onChange: (next: NodeDef) => void;
  onWriteSchemaFile?: (path: string, content: string) => void;
  onPresentationChange?: (patch: NodePresentationStyle) => void;
}): ReactElement {
  if (node === null) {
    return (
      <div
        className="rounded-lg border border-line bg-paper p-4 font-mono text-[11px] text-mute"
        data-testid="node-side-form-empty"
      >
        {labels.empty}
      </div>
    );
  }

  if (node.type === "wait") {
    return (
      <WaitFields
        key={node.id}
        node={node}
        readOnly={readOnly}
        targets={waitTargets}
        onChange={onChange}
      />
    );
  }

  const n = toNodeRecord(node);
  const type = str(n.type);
  const emit = createNodeEmitter(readOnly, onChange);
  const sourceSets = buildKnownSourceSets(participantSources);
  const isAiOutputType = isAiOutputNodeType(type);
  const supportsRepair318 = manifestSupportsOutputRepair(engineMin);

  return (
    <div
      className="grid gap-4 rounded-lg border border-line bg-paper p-4"
      data-testid="node-side-form"
    >
      <div className="font-mono text-[11px] font-bold text-ink">
        {str(n.id)} · {type}
      </div>

      {NodeActionSection({
        emit,
        labels,
        node,
        promptAdapter,
        promptCatalog,
        promptVariableCatalog,
        promptVariableWarnings,
        readOnly,
        type,
      })}

      {NodeActorSettingsSection({
        emit,
        labels,
        mcpOptions,
        node,
        participantSources,
        readOnly,
        schemaFiles,
        sessionNames,
        sourceSets,
        type,
        onWriteSchemaFile,
      })}

      {NodeGatesSection({
        emit,
        labels,
        node,
        readOnly,
      })}

      {NodeDecideSection({
        emit,
        labels,
        node,
        readOnly,
      })}

      {NodeTransitionsSection({
        emit,
        labels,
        node,
        readOnly,
      })}

      {NodeReworkSection({
        emit,
        isAiOutputType,
        labels,
        node,
        readOnly,
        supportsRepair318,
        type,
      })}

      {NodeOutputSection({
        emit,
        engineMin,
        labels,
        node,
        readOnly,
        schemaFiles,
        supportsRepair318,
        onWriteSchemaFile,
      })}

      {onPresentationChange
        ? NodePresentationSection({
            labels,
            presentation,
            onPresentationChange,
          })
        : null}
    </div>
  );
}
