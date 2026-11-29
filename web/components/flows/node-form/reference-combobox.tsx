"use client";

import type {
  ReferenceSourceGroup,
  ReferenceSourceKind,
} from "@/lib/flows/editor/reference-sources";
import type { ReactElement } from "react";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/ui/text-field";

type UnknownSourceKind = Exclude<ReferenceSourceKind, "schema">;

export type ReferenceComboboxProps = {
  value: string;
  groups: readonly ReferenceSourceGroup[];
  label: string;
  placeholder: string;
  emptyHint: string;
  readOnly: boolean;
  testid: string;
  unknownKind?: UnknownSourceKind;
  asRunnerLabel?: string;
  asAgentLabel?: string;
  onInputValue: (value: string) => void;
  onSelect: (value: string, kind: ReferenceSourceKind) => void;
  onUnknownKindChange: (kind: UnknownSourceKind) => void;
};

const GROUP_CLS =
  "font-mono text-[10px] font-bold uppercase tracking-[0.1em] text-mute";

export function ReferenceCombobox({
  value,
  groups,
  label,
  placeholder,
  emptyHint,
  readOnly,
  testid,
  unknownKind,
  asRunnerLabel,
  asAgentLabel,
  onInputValue,
  onSelect,
  onUnknownKindChange,
}: ReferenceComboboxProps): ReactElement {
  const optionCount = groups.reduce(
    (count, group) => count + group.options.length,
    0,
  );
  const showUnknownToggle =
    !readOnly &&
    value.trim().length > 0 &&
    unknownKind !== undefined &&
    asRunnerLabel !== undefined &&
    asAgentLabel !== undefined;

  return (
    <div className="grid gap-2" data-testid={`${testid}-combobox`}>
      <TextField
        disabled={readOnly}
        label={label}
        placeholder={placeholder}
        size="sm"
        testId={testid}
        value={value}
        onChange={(nextValue) => onInputValue(nextValue)}
      />

      {!readOnly ? (
        <div className="grid gap-2" data-testid={`${testid}-options`}>
          {optionCount === 0 ? (
            <p className="font-mono text-[11px] text-mute">{emptyHint}</p>
          ) : (
            groups.map((group) => (
              <div key={`${group.kind}:${group.label}`} className="grid gap-1">
                <div className={GROUP_CLS}>{group.label}</div>
                <div className="grid gap-1">
                  {group.options.map((option) => (
                    <Button
                      key={`${option.kind}:${option.value}`}
                      data-kind={option.kind}
                      data-testid={`${testid}-option`}
                      data-value={option.value}
                      size="sm"
                      type="button"
                      variant="secondary"
                      onClick={() => onSelect(option.value, option.kind)}
                    >
                      <span>{option.label}</span>
                      {option.hint ? (
                        <span className="block text-[10px] text-mute">
                          {option.hint}
                        </span>
                      ) : null}
                    </Button>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      ) : null}

      {showUnknownToggle ? (
        <div className="flex flex-wrap gap-1" data-testid={`${testid}-unknown`}>
          <Button
            data-active={unknownKind === "runner"}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onUnknownKindChange("runner")}
          >
            {asRunnerLabel}
          </Button>
          <Button
            data-active={unknownKind === "agent"}
            size="sm"
            type="button"
            variant="secondary"
            onClick={() => onUnknownKindChange("agent")}
          >
            {asAgentLabel}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
