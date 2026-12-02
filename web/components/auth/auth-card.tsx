"use client";

import type { PublicAuthProvider } from "@/lib/auth/config";
import type { ReactElement, SubmitEvent } from "react";

import {
  ArrowRightIcon,
  EnvelopeIcon,
  EyeIcon,
  EyeSlashIcon,
  GlobeAltIcon,
  KeyIcon,
  LockClosedIcon,
  UserIcon,
} from "@heroicons/react/24/outline";
import { useActionState, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import clsx from "clsx";

import {
  authenticate,
  authenticateWithProvider,
  register,
} from "@/app/(auth)/actions";
import { LogoMark } from "@/components/logo";
import { Tabs } from "@/components/navigation/tabs";
import { Button } from "@/components/ui/button";
import { CheckboxField } from "@/components/ui/checkbox-field";
import { TextField } from "@/components/ui/text-field";

type Mode = "login" | "register";

function strengthOf(v: string): number {
  let s = 0;

  if (v.length >= 8) s = 1;
  if (v.length >= 12) s = 2;
  if (v.length >= 12 && /[A-Z]/.test(v) && /\d/.test(v)) s = 3;
  if (
    v.length >= 14 &&
    /[A-Z]/.test(v) &&
    /\d/.test(v) &&
    /[^A-Za-z0-9]/.test(v)
  )
    s = 4;

  return s;
}

const STRENGTH_TONE = [
  "bg-line",
  "bg-danger",
  "bg-amber",
  "bg-accent-4",
  "bg-good",
] as const;

const FIELD_ICON_CLASS = "h-4 w-4 shrink-0 text-mute";

const AUTH_ERROR_KEYS = {
  invalid: "errorInvalid",
  weak: "errorWeak",
  duplicate: "errorDuplicate",
  registration_disabled: "errorRegistrationDisabled",
  generic: "errorGeneric",
  pending: "errorPending",
  disabled: "errorDisabled",
  domain_not_allowed: "errorDomainNotAllowed",
  group_required: "errorGroupRequired",
  role_required: "errorRoleRequired",
  account_not_provisioned: "errorAccountNotProvisioned",
  link_conflict: "errorLinkConflict",
  email_unverified: "errorEmailUnverified",
  email_conflict: "errorEmailConflict",
  email_missing: "errorEmailMissing",
  session_revoked: "errorSessionRevoked",
  oidc_error: "errorOidcGeneric",
} as const;

type AuthErrorCode = keyof typeof AUTH_ERROR_KEYS;

function resolveAuthErrorKey(code: string): string {
  if (Object.hasOwn(AUTH_ERROR_KEYS, code)) {
    return AUTH_ERROR_KEYS[code as AuthErrorCode];
  }

  return "errorOidcGeneric";
}

function PasswordVisibility({
  label,
  onToggle,
  visible,
}: {
  label: string;
  onToggle: () => void;
  visible: boolean;
}): ReactElement {
  const Icon = visible ? EyeSlashIcon : EyeIcon;

  return (
    <Button
      isIconOnly
      aria-label={label}
      size="sm"
      variant="ghost"
      onPress={onToggle}
    >
      <Icon aria-hidden className="h-4 w-4" />
    </Button>
  );
}

export interface AuthCardProps {
  redirectTo: string;
  localLoginEnabled?: boolean;
  localRegistrationEnabled?: boolean;
  providers?: PublicAuthProvider[];
  initialError?: string;
}

export function AuthCard({
  redirectTo,
  localLoginEnabled = true,
  localRegistrationEnabled = true,
  providers = [],
  initialError,
}: AuthCardProps): ReactElement {
  const t = useTranslations("auth");

  const canRegister = localLoginEnabled && localRegistrationEnabled;
  const [mode, setMode] = useState<Mode>("login");
  const [showLoginPwd, setShowLoginPwd] = useState(false);
  const [showRegPwd, setShowRegPwd] = useState(false);
  const [pwdValue, setPwdValue] = useState("");
  const [forgotOpen, setForgotOpen] = useState(false);
  const [regError, setRegError] = useState<AuthErrorCode | undefined>(
    undefined,
  );
  const [registeredPending, setRegisteredPending] = useState(false);
  const [regPending, setRegPending] = useState(false);
  const [ssoPendingId, setSsoPendingId] = useState<string | null>(null);
  const [ssoError, setSsoError] = useState<AuthErrorCode | undefined>(
    undefined,
  );
  const [isSsoTransitioning, startSsoTransition] = useTransition();

  const [loginState, loginAction, loginPending] = useActionState(
    authenticate,
    undefined,
  );

  const strength = strengthOf(pwdValue);
  const isLogin = !canRegister || mode === "login";
  const hasProviders = providers.length > 0;
  const authBusy = isSsoTransitioning || loginPending;
  const bannerError =
    ssoError ?? (!loginState?.error ? initialError : undefined);

  const handleSsoClick = (providerId: string) => {
    setSsoError(undefined);
    setSsoPendingId(providerId);
    startSsoTransition(async () => {
      try {
        await authenticateWithProvider(providerId, redirectTo);
      } catch (err) {
        // Next.js redirect() throws a framework error carrying a NEXT_REDIRECT
        // digest — rethrow so navigation completes; surface genuine failures.
        if (
          err &&
          typeof err === "object" &&
          "digest" in err &&
          typeof (err as { digest?: unknown }).digest === "string" &&
          (err as { digest: string }).digest.startsWith("NEXT_REDIRECT")
        ) {
          throw err;
        }
        setSsoError("oidc_error");
      } finally {
        setSsoPendingId(null);
      }
    });
  };

  const handleRegisterSubmit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    setRegError(undefined);
    setRegisteredPending(false);
    setRegPending(true);

    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "");
    const email = String(data.get("email") ?? "");
    const password = String(data.get("password") ?? "");

    try {
      const result = await register({ name, email, password });

      if (!result.ok) {
        setRegError(result.error);

        return;
      }

      form.reset();
      setPwdValue("");
      setRegisteredPending(true);
    } catch {
      setRegError("generic");
    } finally {
      setRegPending(false);
    }
  };

  return (
    <div className="relative z-[2] w-full max-w-[420px] rounded-[20px] border border-line bg-paper p-9 pb-7 shadow-[0_1px_0_color-mix(in_oklab,var(--paper)_60%,transparent)_inset,0_32px_64px_-32px_rgba(0,0,0,0.25),0_12px_32px_-16px_rgba(0,0,0,0.12)] [isolation:isolate]">
      <div className="mb-6 flex items-center justify-between">
        <span className="inline-flex items-center gap-2 text-ink">
          <LogoMark className="h-[18px] w-[18px]" />
          <span className="text-sm font-semibold tracking-[-0.01em]">
            m<strong className="font-extrabold not-italic">ai</strong>ster
          </span>
        </span>
        <span className="font-mono text-[10.5px] tracking-[0.04em] text-mute">
          {t("host")}
        </span>
      </div>

      <div className="mb-3.5 inline-flex items-center gap-2 rounded-full bg-ivory py-[5px] pl-4 pr-3 font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-ink-2">
        <span className="-mr-1 h-[5px] w-[5px] rounded-full bg-amber" />
        {isLogin ? t("eyebrowLogin") : t("eyebrowRegister")}
      </div>

      <h1 className="m-0 mb-1.5 text-[26px] font-semibold leading-[1.15] tracking-[-0.02em] text-ink">
        {isLogin ? t("titleLogin") : t("titleRegister")}
      </h1>
      <p className="m-0 mb-[22px] text-[13.5px] leading-[1.55] text-mute">
        {isLogin ? t("subLogin") : t("subRegister")}
      </p>

      {isLogin && bannerError ? (
        <p
          className="mb-4 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] leading-[1.5] text-danger"
          role="alert"
        >
          {t(resolveAuthErrorKey(bannerError))}
        </p>
      ) : null}

      {canRegister ? (
        <Tabs
          activeKey={mode}
          className="mb-[22px]"
          items={[
            { key: "login", label: t("tabLogin") },
            { key: "register", label: t("tabRegister") },
          ]}
          layout="fill"
          mode="tabs"
          tone="sans"
          onSelect={(key) => setMode(key as Mode)}
        />
      ) : null}

      {isLogin && hasProviders ? (
        <div
          aria-busy={isSsoTransitioning}
          className="flex flex-col gap-2.5"
          data-testid="sso-providers"
        >
          {providers.map((provider) => {
            const isProviderPending =
              isSsoTransitioning && ssoPendingId === provider.id;

            return (
              <Button
                key={provider.id}
                fullWidth
                data-busy={isProviderPending ? "true" : undefined}
                data-provider-id={provider.id}
                disabled={authBusy}
                isPending={isProviderPending}
                size="lg"
                type="button"
                variant={localLoginEnabled ? "secondary" : "primary"}
                onClick={() => handleSsoClick(provider.id)}
              >
                {provider.kind === "github" ? (
                  <GlobeAltIcon
                    aria-hidden="true"
                    className="h-4 w-4 opacity-80"
                  />
                ) : (
                  <KeyIcon aria-hidden="true" className="h-4 w-4 opacity-80" />
                )}
                <span>{t("ssoContinueWith", { provider: provider.name })}</span>
              </Button>
            );
          })}

          {localLoginEnabled ? (
            <div className="my-3 flex items-center gap-3 text-[11px] font-mono uppercase tracking-[0.08em] text-mute">
              <span className="h-px flex-1 bg-line" />
              <span>{t("ssoDivider")}</span>
              <span className="h-px flex-1 bg-line" />
            </div>
          ) : null}
        </div>
      ) : null}

      {isLogin && localLoginEnabled ? (
        <form
          key="auth-login"
          action={loginAction}
          aria-busy={loginPending}
          className="flex flex-col gap-3.5"
        >
          <input name="redirectTo" type="hidden" value={redirectTo} />

          <TextField
            required
            autoComplete="email"
            font="sans"
            id="li-email"
            label={t("email")}
            name="email"
            placeholder="you@instance.local"
            startContent={
              <EnvelopeIcon aria-hidden className={FIELD_ICON_CLASS} />
            }
            type="email"
          />

          <div className="flex flex-col gap-1">
            <TextField
              required
              autoComplete="current-password"
              endContent={
                <PasswordVisibility
                  label={t(showLoginPwd ? "hidePassword" : "showPassword")}
                  visible={showLoginPwd}
                  onToggle={() => setShowLoginPwd((value) => !value)}
                />
              }
              font="sans"
              id="li-pwd"
              label={t("password")}
              name="password"
              placeholder={t("passwordPlaceholder")}
              startContent={
                <LockClosedIcon aria-hidden className={FIELD_ICON_CLASS} />
              }
              type={showLoginPwd ? "text" : "password"}
            />
            <Button
              aria-expanded={forgotOpen}
              className="self-end text-amber"
              size="sm"
              variant="ghost"
              onClick={() => setForgotOpen((value) => !value)}
            >
              {t("forgot")}
            </Button>
            {forgotOpen ? (
              <span className="text-[11.5px] leading-[1.5] text-mute">
                {t("forgotPlaceholder")}
              </span>
            ) : null}
          </div>

          <CheckboxField
            defaultSelected
            className="mt-1"
            name="remember"
            value="on"
          >
            {t("remember")}
          </CheckboxField>

          {loginState?.error ? (
            <p className="text-[11.5px] leading-[1.5] text-danger" role="alert">
              {t(resolveAuthErrorKey(loginState.error))}
            </p>
          ) : null}

          <Button
            fullWidth
            className="mt-2"
            disabled={authBusy}
            isPending={loginPending}
            size="lg"
            type="submit"
            variant="primary"
          >
            <span>{t("submitLogin")}</span>
            <ArrowRightIcon aria-hidden="true" className="h-4 w-4 opacity-85" />
          </Button>
        </form>
      ) : null}

      {!isLogin && canRegister ? (
        <form
          key="auth-register"
          aria-busy={regPending}
          className="flex flex-col gap-3.5"
          onSubmit={handleRegisterSubmit}
        >
          {registeredPending ? (
            <p
              className="rounded-lg border border-amber-line bg-amber-soft px-3 py-2.5 text-[12.5px] leading-[1.5] text-amber"
              role="status"
            >
              {t("registerPending")}
            </p>
          ) : null}

          <TextField
            required
            autoComplete="name"
            font="sans"
            id="rg-name"
            label={t("fullName")}
            name="name"
            placeholder="Alex Maister"
            startContent={<UserIcon aria-hidden className={FIELD_ICON_CLASS} />}
          />

          <TextField
            required
            autoComplete="email"
            font="sans"
            id="rg-email"
            label={t("email")}
            name="email"
            placeholder="you@instance.local"
            startContent={
              <EnvelopeIcon aria-hidden className={FIELD_ICON_CLASS} />
            }
            type="email"
          />

          <div className="flex flex-col gap-1.5">
            <TextField
              required
              autoComplete="new-password"
              endContent={
                <PasswordVisibility
                  label={t(showRegPwd ? "hidePassword" : "showPassword")}
                  visible={showRegPwd}
                  onToggle={() => setShowRegPwd((value) => !value)}
                />
              }
              font="sans"
              id="rg-pwd"
              label={t("password")}
              name="password"
              placeholder={t("regPwdPlaceholder")}
              startContent={
                <LockClosedIcon aria-hidden className={FIELD_ICON_CLASS} />
              }
              type={showRegPwd ? "text" : "password"}
              value={pwdValue}
              onChange={setPwdValue}
            />
            <div className="mt-1.5 flex gap-[3px]">
              {[1, 2, 3, 4].map((seg) => (
                <span
                  key={seg}
                  className={clsx(
                    "h-[3px] flex-1 rounded-sm transition-colors",
                    seg <= strength ? STRENGTH_TONE[strength] : "bg-line",
                  )}
                />
              ))}
            </div>
            <span
              className={clsx(
                "mt-0.5 text-[11.5px] leading-[1.5]",
                strength >= 3
                  ? "text-good"
                  : strength === 1
                    ? "text-danger"
                    : "text-mute",
              )}
            >
              {t(`strength${strength}` as `strength${0 | 1 | 2 | 3 | 4}`)}
            </span>
          </div>

          <CheckboxField isRequired className="mt-1">
            {t("terms")}
          </CheckboxField>

          {regError ? (
            <p className="text-[11.5px] leading-[1.5] text-danger" role="alert">
              {t(resolveAuthErrorKey(regError))}
            </p>
          ) : null}

          <Button
            fullWidth
            className="mt-2"
            disabled={regPending}
            size="lg"
            type="submit"
            variant="primary"
          >
            <span>{t("submitRegister")}</span>
            <ArrowRightIcon aria-hidden="true" className="h-4 w-4 opacity-85" />
          </Button>
        </form>
      ) : null}

      {canRegister ? (
        <div className="-mx-9 mt-6 border-t border-line-soft px-9 pt-[18px] text-center text-[13px] text-mute">
          <span>{isLogin ? t("swapToRegister") : t("swapToLogin")}</span>
          <Button
            className="group ml-1 text-amber"
            size="sm"
            variant="ghost"
            onClick={() => setMode(isLogin ? "register" : "login")}
          >
            <span>{isLogin ? t("swapSignup") : t("swapSignin")}</span>
            <ArrowRightIcon
              aria-hidden="true"
              className="h-3.5 w-3.5 transition-transform group-hover:translate-x-1"
            />
          </Button>
        </div>
      ) : null}
    </div>
  );
}
