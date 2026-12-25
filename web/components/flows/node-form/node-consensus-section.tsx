"use client";

import type {
  ActorSourceSets,
  NodeDef,
  NodeRecord,
  NodeSideFormLabels,
} from "@/components/flows/node-form/node-form-types";
import type { ReferenceSourceGroup } from "@/lib/flows/editor/reference-sources";
import type { ReactElement } from "react";

import { PlusIcon, TrashIcon } from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";
import { SECTION_CLS } from "@/components/flows/node-form/node-form-types";
import {
  addNodeParticipant,
  asRec,
  isActorSourceKind,
  patchNodeRecord,
  patchSourceSelection,
  removeNodeParticipant,
  setNodeParticipant,
  setNodeSynthesizer,
  sourceDeclaredKindFor,
  sourceValueFor,
  str,
  strList,
  toNodeRecord,
  unknownSourceKindFor,
} from "@/components/flows/node-form/node-patch-helpers";
import { NodeTargetField } from "@/components/flows/node-form/node-target-field";
import { ReferenceCombobox } from "@/components/flows/node-form/reference-combobox";
import { StringListField } from "@/components/flows/node-form/string-list-field";
import { resolveFreeTextSourceKind } from "@/lib/flows/editor/reference-sources";

export function NodeConsensusSection({
  node,
  labels,
  participantSources,
  sourceSets,
  readOnly,
  emit,
}: {
  node: NodeDef;
  labels: NodeSideFormLabels;
  participantSources: ReferenceSourceGroup[];
  sourceSets: ActorSourceSets;
  readOnly: boolean;
  emit: (next: NodeDef) => void;
}): ReactElement {
  const n = toNodeRecord(node);
  const participants = Array.isArray(n.participants)
    ? (n.participants as NodeRecord[])
    : [];
  const synthesizer = asRec(n.synthesizer);

  return (
    <div className="grid gap-3" data-testid="node-consensus-settings">
      <div className="grid gap-2">
        <div className="flex items-center justify-between gap-2">
          <span className={SECTION_CLS}>{labels.consensus.participants}</span>
          {readOnly ? null : (
            <Button
              aria-label={labels.consensus.addParticipant}
              data-testid="node-consensus-add-participant"
              size="sm"
              type="button"
              variant="secondary"
              onClick={() => emit(addNodeParticipant(node))}
            >
              <PlusIcon aria-hidden="true" className="h-3 w-3" />
              {labels.consensus.addParticipant}
            </Button>
          )}
        </div>
        {participants.map((participant, index) => (
          <div
            key={`${index}:${str(participant.id)}`}
            className="grid grid-cols-1 gap-2 md:grid-cols-[minmax(0,0.8fr)_minmax(0,1.4fr)_auto]"
            data-testid={`node-consensus-participant-${index}`}
          >
            <TextField
              label={labels.consensus.participantId}
              readOnly={readOnly}
              size="sm"
              testId={`node-consensus-participant-id-${index}`}
              value={str(participant.id)}
              onChange={(v) => emit(setNodeParticipant(node, index, { id: v }))}
            />
            <ReferenceCombobox
              asAgentLabel={labels.consensus.asAgent}
              asRunnerLabel={labels.consensus.asRunner}
              emptyHint={labels.consensus.sourceEmptyHint}
              groups={participantSources}
              label={labels.consensus.participantSource}
              placeholder={labels.consensus.sourcePlaceholder}
              readOnly={readOnly}
              testid={`node-consensus-participant-source-${index}`}
              unknownKind={unknownSourceKindFor(
                sourceValueFor(participant),
                sourceDeclaredKindFor(participant),
                sourceSets,
              )}
              value={sourceValueFor(participant)}
              onInputValue={(value) =>
                emit(
                  setNodeParticipant(
                    node,
                    index,
                    patchSourceSelection(
                      resolveFreeTextSourceKind(value, sourceSets),
                      value,
                    ),
                  ),
                )
              }
              onSelect={(value, kind) => {
                if (!isActorSourceKind(kind)) return;
                emit(
                  setNodeParticipant(
                    node,
                    index,
                    patchSourceSelection(kind, value),
                  ),
                );
              }}
              onUnknownKindChange={(kind) =>
                emit(
                  setNodeParticipant(
                    node,
                    index,
                    patchSourceSelection(kind, sourceValueFor(participant)),
                  ),
                )
              }
            />
            {readOnly ? null : (
              <Button
                aria-label={labels.consensus.removeParticipant}
                className="self-end"
                data-testid={`node-consensus-remove-participant-${index}`}
                size="sm"
                type="button"
                variant="danger-soft"
                onClick={() => emit(removeNodeParticipant(node, index))}
              >
                <TrashIcon aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        ))}
      </div>
      <div className="grid gap-1">
        <StringListField
          label={labels.consensus.materialAxes}
          labels={labels.stringList}
          readOnly={readOnly}
          testid="node-consensus-material-axes"
          values={strList(n.material_axes)}
          onChange={(next) =>
            emit(patchNodeRecord(node, (rec) => ({ ...rec, material_axes: next })))
          }
        />
        <p className="font-mono text-[10px] text-mute">
          {labels.consensus.materialAxesHint}
        </p>
      </div>
      <div className="grid grid-cols-1 gap-2">
        <ReferenceCombobox
          asAgentLabel={labels.consensus.asAgent}
          asRunnerLabel={labels.consensus.asRunner}
          emptyHint={labels.consensus.sourceEmptyHint}
          groups={participantSources}
          label={labels.consensus.synthesizerSource}
          placeholder={labels.consensus.sourcePlaceholder}
          readOnly={readOnly}
          testid="node-consensus-synthesizer-source"
          unknownKind={unknownSourceKindFor(
            sourceValueFor(synthesizer),
            sourceDeclaredKindFor(synthesizer),
            sourceSets,
          )}
          value={sourceValueFor(synthesizer)}
          onInputValue={(value) =>
            emit(
              setNodeSynthesizer(
                node,
                patchSourceSelection(
                  resolveFreeTextSourceKind(value, sourceSets),
                  value,
                ),
              ),
            )
          }
          onSelect={(value, kind) => {
            if (!isActorSourceKind(kind)) return;
            emit(setNodeSynthesizer(node, patchSourceSelection(kind, value)));
          }}
          onUnknownKindChange={(kind) =>
            emit(
              setNodeSynthesizer(
                node,
                patchSourceSelection(kind, sourceValueFor(synthesizer)),
              ),
            )
          }
        />
      </div>
      <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
        <NodeTargetField
          label={labels.consensus.roundsMode}
          options={["single_pass", "iterate"]}
          readOnly={readOnly}
          testid="node-consensus-rounds-mode"
          value={str(asRec(n.rounds).mode)}
          onChange={(v) =>
            emit(
              patchNodeRecord(node, (rec) => ({
                ...rec,
                rounds: { ...asRec(rec.rounds), mode: v || "single_pass" },
              })),
            )
          }
        />
        <TextField
          label={labels.consensus.roundsMax}
          readOnly={readOnly}
          size="sm"
          testId="node-consensus-rounds-max"
          type="number"
          value={str(asRec(n.rounds).max)}
          onChange={(v) =>
            emit(
              patchNodeRecord(node, (rec) => ({
                ...rec,
                rounds: {
                  ...asRec(rec.rounds),
                  max: v === "" ? 1 : Number(v),
                },
              })),
            )
          }
        />
        <NodeTargetField
          label={labels.consensus.onNoConsensus}
          options={["escalate"]}
          readOnly={readOnly}
          testid="node-consensus-on-no-consensus"
          value={str(n.on_no_consensus)}
          onChange={(v) =>
            emit(
              patchNodeRecord(node, (rec) => ({
                ...rec,
                on_no_consensus: v || "escalate",
              })),
            )
          }
        />
      </div>
    </div>
  );
}
