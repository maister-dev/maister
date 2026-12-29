"use client";

import type { AgentPackageChoices } from "@/lib/agents/package-profile-choices";
import type { ReactElement } from "react";

import { useState } from "react";

import { TextField, TextareaField } from "@/components/ui/text-field";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { CodeEditor } from "@/components/flows/code-editor";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import {
  AGENT_MODE_KINDS,
  AGENT_MEMORY_KINDS,
  AGENT_RISK_TIER_KINDS,
  AGENT_TRIGGER_KINDS,
  AGENT_WORKSPACE_KINDS,
  AGENT_WORKSPACE_REF_KINDS,
  agentDefinitionFrontmatterSchema,
  capabilityProfileSchema,
} from "@/lib/agents/definition";
import { subagentFrontmatterSchema } from "@/lib/agents/subagent-definition";
import { CronScheduleBuilder } from "@/components/schedules/cron-schedule-builder";
import { EventTriggerPicker } from "@/components/schedules/event-trigger-picker";
import {
  normalizeAgentEventFilters,
  type AgentEventMatchFilters,
} from "@/lib/agents/event-match";
import { AGENT_TRIGGER_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import {
  serializeFrontmatter,
  splitFrontmatter,
} from "@/lib/flows/artifact-frontmatter";

// The frontmatter-bearing artifact kinds this editor serves. Mirrors
// `CodeEditorKind`'s frontmatter members; the Coordinator dispatches here by
// kind. `subagent` (M39 A4) = a capability Claude subagent (lenient schema).
export type FrontmatterArtifactKind =
  "skill" | "agent_definition" | "rule" | "subagent";

export interface FrontmatterArtifactEditorLabels {
  frontmatterHeading: string;
  bodyHeading: string;
  name: string;
  description: string;
  // Platform-agent contract fields (ADR-089 rework): agents/*.md inside a
  // package IS the platform-agent definition.
  agentKind: string;
  agentCompletion: string;
  agentQualification: string;
  agentWorkspace: string;
  agentWorkspaceRef: string;
  agentMode: string;
  agentTriggers: string;
  agentRiskTier: string;
  agentMemory: string;
  agentRunner: string;
  agentRouteWhen?: string;
  agentRouteWhenPlaceholder?: string;
  agentRecommendedHeading: string;
  agentRecommendedRunner: string;
  agentRecommendedCronExpr: string;
  agentRecommendedCronTz: string;
  agentRecommendedEvents: string;
  agentRecommendedMention: string;
  agentProfileSkills?: string;
  agentProfileMcps?: string;
  agentAllSkills?: string;
  agentCapabilityProfile: string;
  agentCapabilityProfileInvalid: string;
  allowedPaths: string;
  forbiddenPaths: string;
  allowedCommands: string;
  requireStructuredResponse: string;
  listHint: string;
  guardrailNotice: string;
  malformedNotice: string;
  rawHeading: string;
  agentSchemaWarning: string;
  subagentSchemaWarning: string;
}

type FieldValue = unknown;

/**
 * Apply a single frontmatter field edit and re-serialize, mutating ONLY the
 * named key. Unknown / passthrough keys keep their position and value (we
 * shallow-clone the parsed mapping, which preserves insertion order), and the
 * markdown body is untouched. A `value` of `undefined` deletes the key.
 *
 * If `content` has no parseable frontmatter (`splitFrontmatter` → `ok:false`),
 * the content is returned unchanged — the malformed path is handled by raw
 * editing in the component, not by silently rewriting a broken document.
 *
 * Editing a field back to its current value is a fixed point (byte-stable),
 * because `serializeFrontmatter` of an untouched mapping round-trips.
 */
export function applyFrontmatterFieldEdit(
  content: string,
  key: string,
  value: FieldValue,
): string {
  const split = splitFrontmatter(content);

  if (!split.ok) {
    return content;
  }

  const next: Record<string, unknown> = { ...(split.frontmatter ?? {}) };

  if (value === undefined) {
    delete next[key];
  } else {
    next[key] = value;
  }

  return serializeFrontmatter({ frontmatter: next, body: split.body });
}

function applyBodyEdit(content: string, body: string): string {
  const split = splitFrontmatter(content);

  if (!split.ok) {
    return content;
  }

  return serializeFrontmatter({ frontmatter: split.frontmatter, body });
}

function asText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;

  return String(value);
}

// Frontmatter list fields (allowed_paths, …) are yaml sequences. We present
// them one-per-line in a <textarea>; blank lines are dropped on the way back.
function linesToList(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function listToLines(value: unknown): string {
  if (!Array.isArray(value)) return "";

  return value.map((item) => asText(item)).join("\n");
}

// A yaml sequence as a string[] — for the enum multi-selects (triggers, events).
function asList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value.map((item) => asText(item)).filter((item) => item.length > 0);
}

const fieldClass = "flex flex-col gap-1.5";

interface FieldProps {
  label: string;
  value: string;
  readOnly: boolean;
  type?: "text" | "number";
  onValue: (next: string) => void;
}

function ArtifactTextField({
  label,
  value,
  readOnly,
  type = "text",
  onValue,
}: FieldProps): ReactElement {
  return (
    <TextField
      label={label}
      readOnly={readOnly}
      size="sm"
      spellCheck={false}
      type={type}
      value={value}
      onChange={onValue}
    />
  );
}

interface ListFieldProps {
  label: string;
  hint: string;
  value: string;
  readOnly: boolean;
  onValue: (next: string) => void;
}

function ListField({
  label,
  hint,
  value,
  readOnly,
  onValue,
}: ListFieldProps): ReactElement {
  return (
    <TextareaField
      label={label}
      placeholder={hint}
      readOnly={readOnly}
      size="sm"
      spellCheck={false}
      value={value}
      onChange={(nextValue) => onValue(nextValue)}
    />
  );
}

interface SelectFieldProps {
  label: string;
  value: string;
  options: readonly string[];
  readOnly: boolean;
  onValue: (next: string) => void;
}

// A closed-enum control. A stored value outside the known set is preserved as an
// extra option (lenient contract: show exactly what the document holds and let
// the ⚠ schema badge flag it) instead of being silently dropped by the select.
function ArtifactEnumField({
  label,
  value,
  options,
  readOnly,
  onValue,
}: SelectFieldProps): ReactElement {
  const opts =
    value !== "" && !options.includes(value) ? [...options, value] : options;

  return (
    <SelectField
      disabled={readOnly}
      label={label}
      options={[
        { value: "", label: `—` },
        ...opts.map((opt) => ({ value: String(opt), label: opt })),
      ]}
      size="sm"
      value={value}
      onChange={onValue}
    />
  );
}

interface MultiSelectFieldProps {
  label: string;
  values: string[];
  options: readonly string[];
  readOnly: boolean;
  onValues: (next: string[]) => void;
}

// A closed multi-enum control (checkbox group). Stored values outside the known
// set are kept as extra checked boxes (same lenient contract as SelectField).
function MultiSelectField({
  label,
  values,
  options,
  readOnly,
  onValues,
}: MultiSelectFieldProps): ReactElement {
  const extras = values.filter((value) => !options.includes(value));
  const toggle = (option: string, checked: boolean): void => {
    onValues(
      checked
        ? [...values, option]
        : values.filter((value) => value !== option),
    );
  };

  return (
    <div className={fieldClass}>
      <span className={FIELD_LABEL_CLASS}>{label}</span>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        {[...options, ...extras].map((option) => (
          <CheckboxField
            key={option}
            disabled={readOnly}
            isSelected={values.includes(option)}
            onChange={(nextValue) => toggle(option, nextValue)}
          >
            {option}
          </CheckboxField>
        ))}
      </div>
    </div>
  );
}

interface CapabilityProfileFieldProps {
  label: string;
  invalidLabel: string;
  readOnly: boolean;
  value: unknown;
  onCommit: (value: unknown) => void;
  onClear: () => void;
}

// `capability_profile` uses the same strict schema as registration. Invalid
// intermediate input is serialized into the package draft so lifecycle gates
// see and reject exactly what the editor shows instead of validating stale data.
function CapabilityProfileField({
  label,
  invalidLabel,
  readOnly,
  value,
  onCommit,
  onClear,
}: CapabilityProfileFieldProps): ReactElement {
  const [draft, setDraft] = useState(() => {
    if (value === undefined) return "";
    if (typeof value === "string") return value;

    return JSON.stringify(value, null, 2);
  });
  const [error, setError] = useState<string | null>(null);

  const handle = (text: string): void => {
    setDraft(text);

    if (text.trim() === "") {
      setError(null);
      onClear();

      return;
    }

    try {
      const parsed: unknown = JSON.parse(text);

      const result = capabilityProfileSchema.safeParse(parsed);

      if (!result.success) {
        const issuePaths = result.error.issues
          .map((issue) => issue.path.join(".") || "capability_profile")
          .join(", ");

        setError(`${invalidLabel}: ${issuePaths}`);
        onCommit(parsed);

        return;
      }

      setError(null);
      onCommit(result.data);
    } catch {
      setError(invalidLabel);
      onCommit(text);
    }
  };

  return (
    <TextareaField
      className={fieldClass}
      errorMessage={error ?? undefined}
      label={label}
      readOnly={readOnly}
      spellCheck={false}
      testId="agent-capability-profile"
      value={draft}
      onChange={handle}
    />
  );
}

export interface FrontmatterArtifactEditorProps {
  packageChoices?: AgentPackageChoices;
  content: string;
  onChange: (next: string) => void;
  kind: FrontmatterArtifactKind;
  readOnly?: boolean;
  labels: FrontmatterArtifactEditorLabels;
}

/**
 * Edits a skill / agent / rule artifact's CONTENT (a `---`-fenced frontmatter
 * document) as a structured FORM over the known fields plus a markdown BODY
 * editor. Every edit re-serializes via `serializeFrontmatter`, preserving
 * unknown keys and leaving untouched fields byte-stable. Malformed frontmatter
 * degrades to a notice + raw editor so the user can repair it without a crash.
 *
 * Uniform contract (`content` + `onChange` + `kind` + `labels`) so the
 * package-files editor can dispatch to this component by inferred kind.
 */
export function FrontmatterArtifactEditor({
  packageChoices,
  content,
  onChange,
  kind,
  readOnly = false,
  labels,
}: FrontmatterArtifactEditorProps): ReactElement {
  const split = splitFrontmatter(content);

  if (!split.ok) {
    return (
      <div className="flex flex-col gap-3">
        <div
          className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[11px] font-semibold text-amber"
          role="alert"
        >
          {labels.malformedNotice}
        </div>
        <div className={fieldClass}>
          <span className={FIELD_LABEL_CLASS}>{labels.rawHeading}</span>
          <CodeEditor
            ariaLabel={labels.rawHeading}
            kind={kind}
            readOnly={readOnly}
            value={content}
            onChange={onChange}
          />
        </div>
      </div>
    );
  }

  const fm = split.frontmatter ?? {};

  // Lenient validation: surface a ⚠ badge for incomplete/invalid platform-agent
  // (strict schema) or subagent (lenient schema) frontmatter, but keep every
  // field editable (never block the save).
  const schemaCheck =
    kind === "agent_definition"
      ? agentDefinitionFrontmatterSchema.safeParse(fm)
      : kind === "subagent"
        ? subagentFrontmatterSchema.safeParse(fm)
        : null;

  const editField = (key: string, value: FieldValue): void => {
    onChange(applyFrontmatterFieldEdit(content, key, value));
  };

  const editTextKey = (key: string) => (next: string) =>
    editField(key, next.length === 0 ? undefined : next);

  const editListKey = (key: string) => (next: string) => {
    const list = linesToList(next);

    editField(key, list.length === 0 ? undefined : list);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 rounded-lg border border-line bg-ivory/40 px-3.5 py-3">
        <span className={FIELD_LABEL_CLASS}>{labels.frontmatterHeading}</span>

        {schemaCheck && !schemaCheck.success ? (
          <div
            className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2 font-mono text-[10.5px] leading-snug text-amber"
            data-testid={
              kind === "subagent"
                ? "subagent-schema-warning"
                : "agent-schema-warning"
            }
            role="alert"
          >
            ⚠{" "}
            {kind === "subagent"
              ? labels.subagentSchemaWarning
              : labels.agentSchemaWarning}
            <ul className="mt-1 list-disc pl-4">
              {schemaCheck.error.issues.slice(0, 6).map((issue) => (
                <li key={`${issue.path.join(".")}:${issue.message}`}>
                  {(issue.path.join(".") || "frontmatter") +
                    ": " +
                    issue.message}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {kind === "rule" ? (
          <RuleFields
            editField={editField}
            editListKey={editListKey}
            fm={fm}
            labels={labels}
            readOnly={readOnly}
          />
        ) : (
          <SkillAgentFields
            editAgentKind={(next) => {
              let updated = applyFrontmatterFieldEdit(
                content,
                "kind",
                next || undefined,
              );

              if (next !== "operational")
                updated = applyFrontmatterFieldEdit(
                  updated,
                  "task_qualification",
                  undefined,
                );
              onChange(
                applyFrontmatterFieldEdit(
                  updated,
                  "completion",
                  next === "operational"
                    ? { contract: "operational_v1" }
                    : undefined,
                ),
              );
            }}
            editAgentQualification={(role) => {
              let updated = applyFrontmatterFieldEdit(
                content,
                "task_qualification",
                role ? { contract: "v1", role } : undefined,
              );

              if (!role && asText(fm.workspace_ref) === "task_target")
                updated = applyFrontmatterFieldEdit(
                  updated,
                  "workspace_ref",
                  undefined,
                );
              if (role === "qualifier") {
                updated = applyFrontmatterFieldEdit(
                  updated,
                  "workspace",
                  "repo_read",
                );
                updated = applyFrontmatterFieldEdit(
                  updated,
                  "workspace_ref",
                  "task_target",
                );
              }
              onChange(updated);
            }}
            editField={editField}
            editTextKey={editTextKey}
            fm={fm}
            kind={kind}
            labels={labels}
            packageChoices={packageChoices}
            readOnly={readOnly}
          />
        )}
      </div>

      <div className={fieldClass}>
        <span className={FIELD_LABEL_CLASS}>{labels.bodyHeading}</span>
        <CodeEditor
          ariaLabel={labels.bodyHeading}
          kind="readme"
          readOnly={readOnly}
          value={split.body}
          onChange={(nextBody) => onChange(applyBodyEdit(content, nextBody))}
        />
      </div>
    </div>
  );
}

interface SkillAgentFieldsProps {
  packageChoices?: AgentPackageChoices;
  fm: Record<string, unknown>;
  // `subagent` renders the lenient name/description form (the agent-only block
  // below is gated to `agent_definition`); extra subagent keys are passthrough.
  kind: "skill" | "agent_definition" | "subagent";
  readOnly: boolean;
  labels: FrontmatterArtifactEditorLabels;
  editAgentKind: (next: string) => void;
  editAgentQualification: (next: string) => void;
  editField: (key: string, value: FieldValue) => void;
  editTextKey: (key: string) => (next: string) => void;
}

function SkillAgentFields({
  packageChoices,
  fm,
  kind,
  readOnly,
  labels,
  editField,
  editAgentKind,
  editAgentQualification,
  editTextKey,
}: SkillAgentFieldsProps): ReactElement {
  // `recommended` is a nested mapping — edits rewrite the whole object and
  // drop it entirely when every sub-field clears (CLEAR-able round-trip).
  const [pickerRevision, setPickerRevision] = useState(0);
  const profile = capabilityProfileSchema.safeParse(
    fm.capability_profile ?? {},
  );
  const editSelection = (
    field: "mcps" | "skills",
    values: string[] | undefined,
  ): void => {
    if (!profile.success) return;
    const next = { ...profile.data, [field]: values };

    if (!values) delete next[field];
    editField("capability_profile", next);
    setPickerRevision((revision) => revision + 1);
  };
  const recommended = (fm.recommended ?? {}) as Record<string, unknown> & {
    runner?: string;
    cron?: { expr?: string; timezone?: string };
    events?: string[];
    eventFilters?: AgentEventMatchFilters;
    mention?: boolean;
  };
  // Hold timezone selection locally when no cron expression is entered yet so
  // choosing a timezone first never writes an invalid `{ expr: "", timezone }`
  // block into frontmatter.
  const [pendingCronTz, setPendingCronTz] = useState<string>(
    () => recommended.cron?.timezone?.trim() || "UTC",
  );
  // Hold the last normalized event filters locally when the user temporarily
  // clears the final event while swapping triggers, keeping the YAML valid
  // (no `eventFilters` without `events`) without wiping their filters.
  const [preservedEventFilters, setPreservedEventFilters] = useState<
    AgentEventMatchFilters | undefined
  >(undefined);
  const effectiveCronTz = recommended.cron?.timezone?.trim() || pendingCronTz;
  const editRecommended = (
    patch: Partial<{
      runner: string;
      cronExpr: string;
      cronTz: string;
      clearCron: boolean;
      events: string[];
      eventFilters: AgentEventMatchFilters | undefined;
      mention: boolean;
    }>,
  ): void => {
    const next: Record<string, unknown> = { ...recommended };

    if ("runner" in patch) {
      const trimmed = (patch.runner ?? "").trim();

      if (trimmed !== "") {
        next.runner = trimmed;
      } else {
        delete next.runner;
      }
    }

    if (patch.clearCron) {
      delete next.cron;
      setPendingCronTz("UTC");
    } else if ("cronExpr" in patch || "cronTz" in patch) {
      // Preserve raw user keystrokes (including trailing spaces while typing a
      // 5-field cron expression); trim only when checking emptiness.
      const cronExpr =
        "cronExpr" in patch
          ? (patch.cronExpr ?? "")
          : (recommended.cron?.expr ?? "");
      const cronTz = (patch.cronTz ?? effectiveCronTz).trim() || "UTC";

      if ("cronTz" in patch) {
        setPendingCronTz(cronTz);
      }

      if (cronExpr.trim() !== "") {
        next.cron = { expr: cronExpr, timezone: cronTz };
      } else {
        delete next.cron;
      }
    }

    if ("events" in patch) {
      const events = patch.events ?? [];

      if (events.length > 0) {
        next.events = events;
        if (next.eventFilters === undefined && preservedEventFilters) {
          next.eventFilters = preservedEventFilters;
          setPreservedEventFilters(undefined);
        }
      } else {
        const currentNormalized = normalizeAgentEventFilters(
          recommended.eventFilters,
        );

        if (currentNormalized) {
          setPreservedEventFilters(currentNormalized);
        }
        delete next.events;
        delete next.eventFilters;
      }
    }

    if ("eventFilters" in patch) {
      const currentEvents = Array.isArray(next.events) ? next.events : [];
      const normalized =
        currentEvents.length > 0
          ? normalizeAgentEventFilters(patch.eventFilters)
          : undefined;

      setPreservedEventFilters(undefined);
      if (normalized) {
        next.eventFilters = normalized;
      } else {
        delete next.eventFilters;
      }
    }

    if ("mention" in patch) {
      if (patch.mention) {
        next.mention = true;
      } else {
        delete next.mention;
      }
    }

    editField("recommended", Object.keys(next).length === 0 ? undefined : next);
  };

  return (
    <>
      <ArtifactTextField
        label={labels.name}
        readOnly={readOnly}
        value={asText(fm.name)}
        onValue={editTextKey("name")}
      />
      <ArtifactTextField
        label={labels.description}
        readOnly={readOnly}
        value={asText(fm.description)}
        onValue={editTextKey("description")}
      />
      {kind === "agent_definition" ? (
        <>
          <ArtifactEnumField
            label={labels.agentKind}
            options={["code_delivery", "operational"]}
            readOnly={readOnly}
            value={asText(fm.kind)}
            onValue={editAgentKind}
          />
          {asText(fm.kind) === "operational" ? (
            <ArtifactTextField
              readOnly
              label={labels.agentCompletion}
              value={asText(
                (fm.completion as { contract?: unknown } | undefined)?.contract,
              )}
              onValue={() => undefined}
            />
          ) : null}
          {asText(fm.kind) === "operational" ? (
            <ArtifactEnumField
              label={labels.agentQualification}
              options={["intake", "qualifier"]}
              readOnly={readOnly}
              value={asText(
                (fm.task_qualification as { role?: unknown } | undefined)?.role,
              )}
              onValue={editAgentQualification}
            />
          ) : null}
          <ArtifactEnumField
            label={labels.agentWorkspace}
            options={AGENT_WORKSPACE_KINDS}
            readOnly={readOnly}
            value={asText(fm.workspace)}
            onValue={editTextKey("workspace")}
          />
          {asText(fm.workspace) === "repo_read" ? (
            <ArtifactEnumField
              label={labels.agentWorkspaceRef}
              options={AGENT_WORKSPACE_REF_KINDS}
              readOnly={readOnly}
              value={asText(fm.workspace_ref)}
              onValue={editTextKey("workspace_ref")}
            />
          ) : null}
          <ArtifactEnumField
            label={labels.agentMode}
            options={AGENT_MODE_KINDS}
            readOnly={readOnly}
            value={asText(fm.mode)}
            onValue={editTextKey("mode")}
          />
          <MultiSelectField
            label={labels.agentTriggers}
            options={AGENT_TRIGGER_KINDS}
            readOnly={readOnly}
            values={asList(fm.triggers)}
            onValues={(next) =>
              editField("triggers", next.length === 0 ? undefined : next)
            }
          />
          <ArtifactEnumField
            label={labels.agentRiskTier}
            options={AGENT_RISK_TIER_KINDS}
            readOnly={readOnly}
            value={asText(fm.risk_tier)}
            onValue={editTextKey("risk_tier")}
          />
          <ArtifactEnumField
            label={labels.agentMemory}
            options={AGENT_MEMORY_KINDS}
            readOnly={readOnly}
            value={asText(fm.memory)}
            onValue={editTextKey("memory")}
          />
          <ArtifactTextField
            label={labels.agentRunner}
            readOnly={readOnly}
            value={asText(fm.runner)}
            onValue={editTextKey("runner")}
          />
          <TextareaField
            className={fieldClass}
            label={labels.agentRouteWhen ?? "Routing guidance (route_when)"}
            placeholder={
              labels.agentRouteWhenPlaceholder ??
              "Suitable tasks, complexity, constraints, exclusions, and expected output (1–2,000 chars)"
            }
            readOnly={readOnly}
            size="sm"
            spellCheck={false}
            testId="agent-route-when"
            value={asText(fm.route_when)}
            onChange={editTextKey("route_when")}
          />
          <p className="m-0 font-mono text-[10.5px] leading-snug text-mute">
            {labels.agentRecommendedHeading}
          </p>
          <ArtifactTextField
            label={labels.agentRecommendedRunner}
            readOnly={readOnly}
            value={asText(recommended.runner)}
            onValue={(next) => editRecommended({ runner: next })}
          />
          <div className="flex flex-col gap-1.5">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
              {labels.agentRecommendedCronExpr}
            </span>
            <CronScheduleBuilder
              allowClear
              showTimezone
              cronExpr={asText(recommended.cron?.expr)}
              hasClearableValue={Boolean(recommended.cron)}
              readOnly={readOnly}
              timezone={effectiveCronTz}
              variant="compact"
              onClear={() => editRecommended({ clearCron: true })}
              onCronChange={(next) => editRecommended({ cronExpr: next })}
              onTimezoneChange={(next) => editRecommended({ cronTz: next })}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.06em] text-mute">
              {labels.agentRecommendedEvents}
            </span>
            <EventTriggerPicker
              allowedKinds={AGENT_TRIGGER_EVENT_KINDS}
              filters={recommended.eventFilters}
              readOnly={readOnly}
              selectedEvents={asList(recommended.events)}
              onEventsChange={(kinds) => editRecommended({ events: kinds })}
              onFiltersChange={(filters) =>
                editRecommended({ eventFilters: filters })
              }
            />
          </div>
          <CheckboxField
            disabled={readOnly}
            isSelected={recommended.mention === true}
            testId="agent-recommended-mention"
            onChange={(nextValue) => editRecommended({ mention: nextValue })}
          >
            {labels.agentRecommendedMention}
          </CheckboxField>
          {packageChoices &&
          profile.success &&
          labels.agentAllSkills &&
          labels.agentProfileSkills &&
          labels.agentProfileMcps ? (
            <fieldset className="grid gap-2" disabled={readOnly}>
              <CheckboxField
                isSelected={profile.data.skills === undefined}
                onChange={(nextValue) =>
                  editSelection("skills", nextValue ? undefined : [])
                }
              >
                {labels.agentAllSkills}
              </CheckboxField>
              {profile.data.skills !== undefined && (
                <MultiSelectField
                  label={labels.agentProfileSkills}
                  options={packageChoices.skills}
                  readOnly={readOnly}
                  values={profile.data.skills}
                  onValues={(values) => editSelection("skills", values)}
                />
              )}
              <MultiSelectField
                label={labels.agentProfileMcps}
                options={packageChoices.mcps}
                readOnly={readOnly}
                values={profile.data.mcps ?? []}
                onValues={(values) => editSelection("mcps", values)}
              />
            </fieldset>
          ) : null}
          <CapabilityProfileField
            key={pickerRevision}
            invalidLabel={labels.agentCapabilityProfileInvalid}
            label={labels.agentCapabilityProfile}
            readOnly={readOnly}
            value={fm.capability_profile}
            onClear={() => editField("capability_profile", undefined)}
            onCommit={(next) => editField("capability_profile", next)}
          />
        </>
      ) : null}
    </>
  );
}

interface RuleFieldsProps {
  fm: Record<string, unknown>;
  readOnly: boolean;
  labels: FrontmatterArtifactEditorLabels;
  editField: (key: string, value: FieldValue) => void;
  editListKey: (key: string) => (next: string) => void;
}

function RuleFields({
  fm,
  readOnly,
  labels,
  editField,
  editListKey,
}: RuleFieldsProps): ReactElement {
  return (
    <>
      <p className="m-0 font-mono text-[10.5px] leading-snug text-mute">
        {labels.guardrailNotice}
      </p>
      <ListField
        hint={labels.listHint}
        label={labels.allowedPaths}
        readOnly={readOnly}
        value={listToLines(fm.allowed_paths)}
        onValue={editListKey("allowed_paths")}
      />
      <ListField
        hint={labels.listHint}
        label={labels.forbiddenPaths}
        readOnly={readOnly}
        value={listToLines(fm.forbidden_paths)}
        onValue={editListKey("forbidden_paths")}
      />
      <ListField
        hint={labels.listHint}
        label={labels.allowedCommands}
        readOnly={readOnly}
        value={listToLines(fm.allowed_commands)}
        onValue={editListKey("allowed_commands")}
      />
      <CheckboxField
        disabled={readOnly}
        isSelected={fm.require_structured_response === true}
        onChange={(nextValue) =>
          editField("require_structured_response", nextValue ? true : undefined)
        }
      >
        {labels.requireStructuredResponse}
      </CheckboxField>
    </>
  );
}
