"use client";

import type { ReactElement } from "react";

import { useState } from "react";
import { useTranslations } from "next-intl";

import { ModalSurface } from "@/components/ui/modal";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import { WEBHOOK_EVENT_TYPES, isReferenceEvent } from "@/lib/webhooks/taxonomy";

export type WebhookMethod = "POST" | "PUT";

const METHODS: readonly WebhookMethod[] = ["POST", "PUT"];

// All selectable event-type options for the multiselect: the canonical taxonomy
// plus the "*" wildcard (every event). NO secret value is ever part of this set.
const EVENT_TYPE_OPTIONS: readonly string[] = [
  "*",
  ...WEBHOOK_EVENT_TYPES.filter((type) => !isReferenceEvent(type)),
];

// The modal's view of one subscription. There is intentionally NO raw secret
// value field here — only `env:NAME` REFERENCE strings — so a plaintext secret
// can never be typed into, rendered by, or submitted from this form.
export interface SubscriptionModalValue {
  name: string;
  url: string;
  method: WebhookMethod;
  headers: Record<string, string>;
  event_types: string[];
  signing_secret_ref: string;
  secondary_signing_secret_ref: string | null;
  enabled: boolean;
}

export interface SubscriptionModalProps {
  open: boolean;
  mode: "create" | "edit";
  initial?: SubscriptionModalValue;
  onSubmit: (value: SubscriptionModalValue) => void;
  onClose: () => void;
}

interface HeaderRow {
  key: string;
  value: string;
}

type FormState = {
  name: string;
  url: string;
  method: WebhookMethod;
  headers: HeaderRow[];
  eventTypes: string[];
  signingSecretRef: string;
  secondarySigningSecretRef: string;
  enabled: boolean;
};

function seedForm(
  mode: "create" | "edit",
  initial?: SubscriptionModalValue,
): FormState {
  if (mode === "edit" && initial) {
    return {
      name: initial.name,
      url: initial.url,
      method: initial.method,
      headers: Object.entries(initial.headers).map(([key, value]) => ({
        key,
        value,
      })),
      eventTypes: [...initial.event_types],
      signingSecretRef: initial.signing_secret_ref,
      secondarySigningSecretRef: initial.secondary_signing_secret_ref ?? "",
      enabled: initial.enabled,
    };
  }

  return {
    name: "",
    url: "",
    method: "POST",
    headers: [],
    eventTypes: [],
    signingSecretRef: "",
    secondarySigningSecretRef: "",
    enabled: true,
  };
}

function toValue(form: FormState): SubscriptionModalValue {
  const headers: Record<string, string> = {};

  for (const row of form.headers) {
    const key = row.key.trim();

    if (key) headers[key] = row.value;
  }

  const secondary = form.secondarySigningSecretRef.trim();

  return {
    name: form.name.trim(),
    url: form.url.trim(),
    method: form.method,
    headers,
    event_types: form.eventTypes,
    signing_secret_ref: form.signingSecretRef.trim(),
    secondary_signing_secret_ref: secondary || null,
    enabled: form.enabled,
  };
}

export function SubscriptionModal({
  open,
  mode,
  initial,
  onSubmit,
  onClose,
}: SubscriptionModalProps): ReactElement | null {
  const t = useTranslations("webhooks");
  const [form, setForm] = useState<FormState>(() => seedForm(mode, initial));

  if (!open) return null;

  const value = toValue(form);
  const canSubmit =
    value.name.length > 0 &&
    value.url.length > 0 &&
    value.signing_secret_ref.length > 0 &&
    value.event_types.length > 0;

  function patchForm(patch: Partial<FormState>): void {
    setForm((current) => ({ ...current, ...patch }));
  }

  function toggleEventType(type: string): void {
    setForm((current) => {
      const has = current.eventTypes.includes(type);

      return {
        ...current,
        eventTypes: has
          ? current.eventTypes.filter((eventType) => eventType !== type)
          : [...current.eventTypes, type],
      };
    });
  }

  function patchHeader(index: number, patch: Partial<HeaderRow>): void {
    setForm((current) => ({
      ...current,
      headers: current.headers.map((row, i) =>
        i === index ? { ...row, ...patch } : row,
      ),
    }));
  }

  function addHeader(): void {
    setForm((current) => ({
      ...current,
      headers: [...current.headers, { key: "", value: "" }],
    }));
  }

  function removeHeader(index: number): void {
    setForm((current) => ({
      ...current,
      headers: current.headers.filter((_, i) => i !== index),
    }));
  }

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      closeLabel={t("close")}
      size="lg"
      title={mode === "create" ? t("createTitle") : t("editTitle")}
      titleId="webhook-subscription-modal-title"
      onClose={onClose}
    >
      <div className="flex flex-col gap-4">
        <TextField
          autoComplete="off"
          label={t("fieldName")}
          size="sm"
          spellCheck={false}
          type="text"
          value={form.name}
          onChange={(nextValue) => patchForm({ name: nextValue })}
        />

        <TextField
          autoComplete="off"
          label={t("fieldUrl")}
          placeholder="https://example.com/hooks"
          size="sm"
          spellCheck={false}
          type="text"
          value={form.url}
          onChange={(nextValue) => patchForm({ url: nextValue })}
        />

        <SelectField
          label={t("fieldMethod")}
          options={[
            ...METHODS.map((method) => ({
              value: String(method),
              label: method,
            })),
          ]}
          size="sm"
          value={form.method}
          onChange={(nextValue) =>
            patchForm({ method: nextValue as WebhookMethod })
          }
        />

        <fieldset className="flex flex-col gap-1.5 border-0 p-0">
          <span className={FIELD_LABEL_CLASS}>{t("fieldEventTypes")}</span>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {EVENT_TYPE_OPTIONS.map((type) => (
              <CheckboxField
                key={type}
                isSelected={form.eventTypes.includes(type)}
                onChange={() => toggleEventType(type)}
              >
                {type === "*" ? t("allEvents") : type}
              </CheckboxField>
            ))}
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-1.5 border-0 p-0">
          <span className={FIELD_LABEL_CLASS}>{t("fieldHeaders")}</span>
          <span className="font-mono text-[10px] text-mute">
            {t("headersHint")}
          </span>
          <div className="flex flex-col gap-2">
            {form.headers.map((row, index) => (
              <div key={index} className="flex items-center gap-2">
                <TextField
                  aria-label={t("headerKeyLabel")}
                  autoComplete="off"
                  placeholder={t("headerKeyPlaceholder")}
                  size="sm"
                  spellCheck={false}
                  type="text"
                  value={row.key}
                  onChange={(nextValue) =>
                    patchHeader(index, { key: nextValue })
                  }
                />
                <TextField
                  aria-label={t("headerValueLabel")}
                  autoComplete="off"
                  placeholder="env:HOOK_TOKEN"
                  size="sm"
                  spellCheck={false}
                  type="text"
                  value={row.value}
                  onChange={(nextValue) =>
                    patchHeader(index, { value: nextValue })
                  }
                />
                <Button
                  aria-label={t("removeHeader")}
                  size="sm"
                  type="button"
                  variant="ghost"
                  onClick={() => removeHeader(index)}
                >
                  ✕
                </Button>
              </div>
            ))}
            <Button
              className="self-start"
              size="sm"
              type="button"
              variant="secondary"
              onClick={addHeader}
            >
              {t("addHeader")}
            </Button>
          </div>
        </fieldset>

        <div className="flex flex-col gap-1.5">
          <TextField
            autoComplete="off"
            label={t("fieldSigningSecretRef")}
            placeholder="env:WEBHOOK_SIGNING_SECRET"
            size="sm"
            spellCheck={false}
            type="text"
            value={form.signingSecretRef}
            onChange={(nextValue) => patchForm({ signingSecretRef: nextValue })}
          />
          <span className="font-mono text-[10px] text-mute">
            {t("secretRefHint")}
          </span>
        </div>

        <div className="flex flex-col gap-1.5">
          <TextField
            autoComplete="off"
            label={t("fieldSecondarySigningSecretRef")}
            placeholder="env:WEBHOOK_SIGNING_SECRET_NEXT"
            size="sm"
            spellCheck={false}
            type="text"
            value={form.secondarySigningSecretRef}
            onChange={(nextValue) =>
              patchForm({ secondarySigningSecretRef: nextValue })
            }
          />
          <span className="font-mono text-[10px] text-mute">
            {t("secretRefHint")}
          </span>
        </div>

        <CheckboxField
          isSelected={form.enabled}
          onChange={(nextValue) => patchForm({ enabled: nextValue })}
        >
          {t("fieldEnabled")}
        </CheckboxField>
      </div>

      <div className="flex items-center justify-end gap-2 border-t border-line px-5 py-4">
        <Button size="sm" type="button" variant="secondary" onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button
          disabled={!canSubmit}
          size="sm"
          type="button"
          variant="primary"
          onClick={() => onSubmit(value)}
        >
          {t("save")}
        </Button>
      </div>
    </ModalSurface>
  );
}
