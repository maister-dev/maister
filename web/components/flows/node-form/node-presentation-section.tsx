"use client";

import type {
  NodePresentationStyle,
  NodeSideFormLabels,
} from "@/components/flows/node-form/node-form-types";
import type { ReactElement } from "react";

import { FIELD_LABEL_CLASS, fieldRecipe } from "@/components/ui/primitives";
import { TextField } from "@/components/ui/text-field";
import { SECTION_CLS } from "@/components/flows/node-form/node-form-types";
import { str } from "@/components/flows/node-form/node-patch-helpers";

const FIELD_CLS = fieldRecipe({ size: "sm" });

export function NodePresentationSection({
  labels,
  presentation,
  onPresentationChange,
}: {
  labels: NodeSideFormLabels;
  presentation?: NodePresentationStyle;
  onPresentationChange: (patch: NodePresentationStyle) => void;
}): ReactElement {
  return (
    <section className="grid gap-2" data-testid="node-presentation">
      <h3 className={SECTION_CLS}>{labels.presentation}</h3>
      <div className="grid grid-cols-2 gap-2">
        <TextField
          label={labels.presentationWidth}
          size="sm"
          testId="node-presentation-width"
          type="number"
          value={str(presentation?.width)}
          onChange={(v) =>
            onPresentationChange({
              width: v === "" ? undefined : Number(v),
            })
          }
        />
        <TextField
          label={labels.presentationHeight}
          size="sm"
          testId="node-presentation-height"
          type="number"
          value={str(presentation?.height)}
          onChange={(v) =>
            onPresentationChange({
              height: v === "" ? undefined : Number(v),
            })
          }
        />
      </div>
      <label className="grid gap-1">
        <span className={FIELD_LABEL_CLASS}>{labels.presentationColor}</span>
        <input
          className={FIELD_CLS}
          data-testid="node-presentation-color"
          type="color"
          value={presentation?.color ?? "#000000"}
          onChange={(e) => onPresentationChange({ color: e.target.value })}
        />
      </label>
    </section>
  );
}
