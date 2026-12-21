"use client";

import type { ReactElement } from "react";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import {
  KeyValueRows,
  rowsFromRecord,
  type KeyValueRow,
} from "@/components/settings/key-value-rows";
import { ModalSurface } from "@/components/ui/modal";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { SelectField } from "@/components/ui/select-field";
import { TextField } from "@/components/ui/text-field";
import { Button } from "@/components/ui/button";
import { FIELD_LABEL_CLASS } from "@/components/ui/primitives";
import {
  WEBHOOK_EVENT_TYPES,
  isAttentionWebhookEventType,
  isReferenceEvent,
} from "@/lib/webhooks/taxonomy";

export type WebhookMethod = "POST" | "PUT";

const METHODS: readonly WebhookMethod[] = ["POST", "PUT"];

// All selectable event-type options for project/platform webhook subscriptions:
// excludes reference-only events, user-scoped `attention.*` events, and `ping`.
const EVENT_TYPE_OPTIONS: readonly string[] = [
  "*",
  ...WEBHOOK_EVENT_TYPES.filter(
    (type) =>
      !isReferenceEvent(type) &&
      !isAttentionWebhookEventType(type) &&
      type !== "ping",
  ),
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
  busy?: boolean;
  error?: string | null;
  onSubmit: (value: SubscriptionModalValue) => void;
  onClose: () => void;
}

type FormState = {
  name: string;
  url: string;
  method: WebhookMethod;
  headers: KeyValueRow[];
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
      headers: rowsFromRecord(initial.headers),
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
  ...props
}: SubscriptionModalProps): ReactElement | null {
  return open ? <SubscriptionForm key={props.mode} {...props} /> : null;
}

function SubscriptionForm({
  mode,
  initial,
  busy = false,
  error = null,
  onSubmit,
  onClose,
}: Omit<SubscriptionModalProps, "open">): ReactElement {
  const t = useTranslations("webhooks");
  const formId = useId();
  const [form, setForm] = useState<FormState>(() => seedForm(mode, initial));

  const value = toValue(form);
  const canSubmit =
    !busy &&
    value.name.length > 0 &&
    value.url.length > 0 &&
    value.signing_secret_ref.length > 0 &&
    value.event_types.length > 0;
  const eventTypeOptions = [
    ...EVENT_TYPE_OPTIONS,
    ...form.eventTypes.filter((type) => !EVENT_TYPE_OPTIONS.includes(type)),
  ];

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

  return (
    <ModalSurface
      isOpen
      bodyClassName="space-y-3"
      busy={busy}
      closeLabel={t("close")}
      footer={
        <>
          <Button
            disabled={busy}
            size="sm"
            type="button"
            variant="secondary"
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <Button
            disabled={!canSubmit}
            form={formId}
            size="sm"
            type="submit"
            variant="primary"
          >
            {t("save")}
          </Button>
        </>
      }
      size="lg"
      title={mode === "create" ? t("createTitle") : t("editTitle")}
      titleId="webhook-subscription-modal-title"
      onClose={onClose}
    >
      <form
        aria-busy={busy}
        className="flex flex-col gap-4"
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && canSubmit) onSubmit(value);
        }}
      >
        {error ? (
          <div
            aria-live="assertive"
            className="rounded-lg border border-[color-mix(in_oklab,var(--danger)_35%,var(--line))] bg-danger-soft px-3 py-2 font-mono text-[11px] font-semibold text-danger"
            role="alert"
          >
            {error}
          </div>
        ) : null}
        <TextField
          // eslint-disable-next-line jsx-a11y-x/no-autofocus -- User-opened dialogs send focus to their first field.
          autoFocus
          autoComplete="off"
          disabled={busy}
          label={t("fieldName")}
          size="sm"
          spellCheck={false}
          type="text"
          value={form.name}
          onChange={(nextValue) => patchForm({ name: nextValue })}
        />

        <TextField
          autoComplete="off"
          disabled={busy}
          label={t("fieldUrl")}
          placeholder="https://example.com/hooks"
          size="sm"
          spellCheck={false}
          type="text"
          value={form.url}
          onChange={(nextValue) => patchForm({ url: nextValue })}
        />

        <SelectField
          disabled={busy}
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
          <legend className={FIELD_LABEL_CLASS}>{t("fieldEventTypes")}</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {eventTypeOptions.map((type) => (
              <CheckboxField
                key={type}
                disabled={busy}
                isSelected={form.eventTypes.includes(type)}
                onChange={() => toggleEventType(type)}
              >
                {type === "*" ? t("allEvents") : type}
              </CheckboxField>
            ))}
          </div>
        </fieldset>

        <fieldset className="border-0 p-0">
          <legend className="sr-only">{t("fieldHeaders")}</legend>
          <KeyValueRows
            disabled={busy}
            labels={{
              title: t("fieldHeaders"),
              hint: t("headersHint"),
              key: t("headerKeyLabel"),
              value: t("headerValueLabel"),
              add: t("addHeader"),
              remove: t("removeHeader"),
            }}
            rows={form.headers}
            onChange={(headers) => patchForm({ headers })}
          />
        </fieldset>

        <div className="flex flex-col gap-1.5">
          <TextField
            autoComplete="off"
            disabled={busy}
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
            disabled={busy}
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
          disabled={busy}
          isSelected={form.enabled}
          onChange={(nextValue) => patchForm({ enabled: nextValue })}
        >
          {t("fieldEnabled")}
        </CheckboxField>
      </form>
    </ModalSurface>
  );
}
