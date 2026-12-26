"use client";

import type { StringListFieldLabels } from "@/components/flows/node-form/string-list-field";
import type { FlowMetadata, FlowYamlV1 } from "@/lib/config.schema";
import type { ReactElement, ReactNode } from "react";

import { PlusIcon, TrashIcon } from "@heroicons/react/24/outline";

import { Button } from "@/components/ui/button";
import { SelectField } from "@/components/ui/select-field";
import { TextField, TextareaField } from "@/components/ui/text-field";
import { StringListField } from "@/components/flows/node-form/string-list-field";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { manifestSupportsPolicies } from "@/lib/config.schema";
import { compactSparseDefaults } from "@/lib/flows/editor/manifest-normalize";
import { manifestSupportsOutputRepair } from "@/lib/flows/graph/output-repair";

export type FlowMetadataFormLabels = {
  heading: string;
  hint: string;
  title: string;
  summary: string;
  routeWhen: string;
  routeWhenHint: string;
  labels: string;
  labelsList: StringListFieldLabels;
  links: {
    field: string;
    add: string;
    remove: string;
    title: string;
    url: string;
    kind: string;
  };
  sources: {
    field: string;
    add: string;
    remove: string;
    component: string;
    origin: string;
  };
  defaultsSessionPolicy?: string;
  defaultsOutputRepair?: string;
  defaultsOutputRepairMaxTurns?: string;
  optionUnset?: string;
  optionResume?: string;
  optionNewSession?: string;
  optionEnabled?: string;
  optionDisabled?: string;
};

type LinkRow = NonNullable<FlowMetadata["links"]>[number];
type SourceRow = NonNullable<FlowMetadata["sources"]>[number];

// Flow-level `metadata` editor for the Studio graph editor's right sidebar,
// shown when NO node is selected (the flow "header": title/summary/labels/
// route_when/links/sources). Controlled by the live manifest; blank rows are
// kept here and pruned at the canvas→YAML serialize boundary
// (pruneManifestMetadata), mirroring how NodeSideForm's list fields behave.
export function FlowMetadataForm({
  metadata,
  defaults,
  engineMin,
  labels,
  readOnly = false,
  onChange,
  onDefaultsChange,
}: {
  metadata: FlowMetadata | undefined;
  defaults?: FlowYamlV1["defaults"];
  engineMin?: string;
  labels: FlowMetadataFormLabels;
  readOnly?: boolean;
  onChange: (next: FlowMetadata) => void;
  onDefaultsChange?: (next: FlowYamlV1["defaults"]) => void;
}): ReactElement {
  const m: FlowMetadata = metadata ?? {};
  const links: LinkRow[] = m.links ?? [];
  const sources: SourceRow[] = m.sources ?? [];
  const supportsRepair318 = manifestSupportsOutputRepair(engineMin);
  const repairReadOnly = readOnly || !supportsRepair318;

  const patch = (next: Partial<FlowMetadata>): void =>
    onChange({ ...m, ...next });

  const setLinkAt = (index: number, row: Partial<LinkRow>): void =>
    patch({
      links: links.map((entry, i) =>
        i === index ? { ...entry, ...row } : entry,
      ),
    });

  const setSourceAt = (index: number, row: Partial<SourceRow>): void =>
    patch({
      sources: sources.map((entry, i) =>
        i === index ? { ...entry, ...row } : entry,
      ),
    });

  return (
    <div className="grid gap-3" data-testid="flow-metadata-form">
      <div>
        <h3 className="font-mono text-[10px] font-bold uppercase tracking-[0.1em] text-ink">
          {labels.heading}
        </h3>
        <p className="mt-1 font-mono text-[10px] leading-[1.4] text-mute">
          {labels.hint}
        </p>
      </div>

      <TextField
        disabled={readOnly}
        label={labels.title}
        size="sm"
        testId="flow-meta-title"
        value={m.title ?? ""}
        onChange={(value) => patch({ title: value })}
      />

      <TextareaField
        disabled={readOnly}
        label={labels.summary}
        size="sm"
        testId="flow-meta-summary"
        value={m.summary ?? ""}
        onChange={(value) => patch({ summary: value })}
      />

      <TextareaField
        description={labels.routeWhenHint}
        disabled={readOnly}
        label={labels.routeWhen}
        size="sm"
        testId="flow-meta-route-when"
        value={m.route_when ?? ""}
        onChange={(value) => patch({ route_when: value })}
      />

      <StringListField
        label={labels.labels}
        labels={labels.labelsList}
        readOnly={readOnly}
        testid="flow-meta-labels"
        values={m.labels ?? []}
        onChange={(next) => patch({ labels: next })}
      />

      <RowGroup
        add={labels.links.add}
        count={links.length}
        field={labels.links.field}
        readOnly={readOnly}
        testid="flow-meta-links"
        onAdd={() => patch({ links: [...links, { title: "", url: "" }] })}
      >
        {links.map((link, i) => (
          <Row
            key={i}
            index={i}
            readOnly={readOnly}
            remove={labels.links.remove}
            testid="flow-meta-link"
            onRemove={() => patch({ links: links.filter((_, j) => j !== i) })}
          >
            <TextField
              aria-label={`${labels.links.title} ${i + 1}`}
              disabled={readOnly}
              placeholder={labels.links.title}
              size="sm"
              testId={`flow-meta-link-${i}-title`}
              value={link.title}
              onChange={(nextValue) => setLinkAt(i, { title: nextValue })}
            />
            <TextField
              aria-label={`${labels.links.url} ${i + 1}`}
              disabled={readOnly}
              placeholder={labels.links.url}
              size="sm"
              testId={`flow-meta-link-${i}-url`}
              value={link.url}
              onChange={(nextValue) => setLinkAt(i, { url: nextValue })}
            />
            <TextField
              aria-label={`${labels.links.kind} ${i + 1}`}
              disabled={readOnly}
              placeholder={labels.links.kind}
              size="sm"
              testId={`flow-meta-link-${i}-kind`}
              value={link.kind ?? ""}
              onChange={(nextValue) => setLinkAt(i, { kind: nextValue })}
            />
          </Row>
        ))}
      </RowGroup>

      <RowGroup
        add={labels.sources.add}
        count={sources.length}
        field={labels.sources.field}
        readOnly={readOnly}
        testid="flow-meta-sources"
        onAdd={() =>
          patch({ sources: [...sources, { component: "", origin: "" }] })
        }
      >
        {sources.map((source, i) => (
          <Row
            key={i}
            index={i}
            readOnly={readOnly}
            remove={labels.sources.remove}
            testid="flow-meta-source"
            onRemove={() =>
              patch({ sources: sources.filter((_, j) => j !== i) })
            }
          >
            <TextField
              aria-label={`${labels.sources.component} ${i + 1}`}
              disabled={readOnly}
              placeholder={labels.sources.component}
              size="sm"
              testId={`flow-meta-source-${i}-component`}
              value={source.component}
              onChange={(nextValue) => setSourceAt(i, { component: nextValue })}
            />
            <TextField
              aria-label={`${labels.sources.origin} ${i + 1}`}
              disabled={readOnly}
              placeholder={labels.sources.origin}
              size="sm"
              testId={`flow-meta-source-${i}-origin`}
              value={source.origin}
              onChange={(nextValue) => setSourceAt(i, { origin: nextValue })}
            />
          </Row>
        ))}
      </RowGroup>
      {onDefaultsChange ? (
        <div
          className="grid gap-2 border-t border-line pt-3"
          data-testid="flow-defaults-form"
        >
          <SelectField
            disabled={readOnly || !manifestSupportsPolicies(engineMin)}
            label={labels.defaultsSessionPolicy ?? "Default session policy"}
            options={[
              { value: "", label: labels.optionUnset ?? "—" },
              { value: "resume", label: labels.optionResume ?? "resume" },
              {
                value: "new_session",
                label: labels.optionNewSession ?? "new_session",
              },
            ]}
            size="sm"
            testId="flow-defaults-session-policy"
            value={defaults?.session_policy ?? ""}
            onChange={(v) =>
              onDefaultsChange(
                compactSparseDefaults({
                  ...(defaults ?? {}),
                  session_policy: v || undefined,
                }) as FlowYamlV1["defaults"],
              )
            }
          />
          {supportsRepair318 || defaults?.output_repair !== undefined ? (
            <div className="grid gap-2">
              <SelectField
                disabled={repairReadOnly}
                label={
                  labels.defaultsOutputRepair ?? "Default output repair (3.18+)"
                }
                options={[
                  { value: "", label: labels.optionUnset ?? "—" },
                  { value: "enabled", label: labels.optionEnabled ?? "enabled" },
                  {
                    value: "disabled",
                    label: labels.optionDisabled ?? "disabled",
                  },
                ]}
                size="sm"
                testId="flow-defaults-output-repair-enabled"
                value={
                  defaults?.output_repair?.enabled === true
                    ? "enabled"
                    : defaults?.output_repair?.enabled === false
                      ? "disabled"
                      : ""
                }
                onChange={(v) =>
                  onDefaultsChange(
                    compactSparseDefaults({
                      ...(defaults ?? {}),
                      output_repair:
                        v === "enabled"
                          ? { ...(defaults?.output_repair ?? {}), enabled: true }
                          : v === "disabled"
                            ? { enabled: false }
                            : undefined,
                    }) as FlowYamlV1["defaults"],
                  )
                }
              />
              {defaults?.output_repair?.enabled === true ? (
                <TextField
                  disabled={repairReadOnly}
                  label={
                    labels.defaultsOutputRepairMaxTurns ??
                    "Default max repair turns (1–5)"
                  }
                  max={5}
                  min={1}
                  size="sm"
                  step={1}
                  testId="flow-defaults-output-repair-max-turns"
                  type="number"
                  value={
                    defaults?.output_repair?.max_turns !== undefined
                      ? String(defaults.output_repair.max_turns)
                      : ""
                  }
                  onChange={(v) => {
                    const parsed = Number(v);

                    onDefaultsChange(
                      compactSparseDefaults({
                        ...(defaults ?? {}),
                        output_repair: {
                          ...(defaults?.output_repair ?? {}),
                          max_turns:
                            v === "" || !Number.isFinite(parsed)
                              ? undefined
                              : parsed,
                        },
                      }) as FlowYamlV1["defaults"],
                    );
                  }}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function RowGroup({
  field,
  count,
  testid,
  add,
  readOnly,
  onAdd,
  children,
}: {
  field: string;
  count: number;
  testid: string;
  add: string;
  readOnly: boolean;
  onAdd: () => void;
  children: ReactNode;
}): ReactElement {
  return (
    <div className="grid gap-1.5">
      <span className={FIELD_LABEL_CLASS}>
        {field} ({count})
      </span>
      <div className="grid gap-1.5" data-testid={testid}>
        {children}
      </div>
      {readOnly ? null : (
        <Button
          data-testid={`${testid}-add`}
          size="sm"
          type="button"
          variant="secondary"
          onClick={onAdd}
        >
          <PlusIcon className="h-3.5 w-3.5" />
          {add}
        </Button>
      )}
    </div>
  );
}

function Row({
  index,
  testid,
  remove,
  readOnly,
  onRemove,
  children,
}: {
  index: number;
  testid: string;
  remove: string;
  readOnly: boolean;
  onRemove: () => void;
  children: ReactNode;
}): ReactElement {
  return (
    <div
      className="grid gap-1.5 rounded-md border border-line bg-ivory p-1.5"
      data-testid={`${testid}-${index}`}
    >
      {children}
      {readOnly ? null : (
        <Button
          aria-label={remove}
          data-testid={`${testid}-remove-${index}`}
          size="sm"
          type="button"
          variant="danger-soft"
          onClick={onRemove}
        >
          <TrashIcon className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}
