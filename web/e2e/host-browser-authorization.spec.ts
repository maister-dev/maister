import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { expect, test } from "@playwright/test";

const exec = promisify(execFile);

test("E2E-HBA-09 E2E-HBA-10 E2E-EDGE-HBA-06 E2E-EDGE-HBA-10 authorizes one owned host through the production TLS boundary", async () => {
  const release = process.env.MAISTER_STAGE_D_CURRENT_RELEASE;
  const previousRelease = process.env.MAISTER_BROWSER_AUTH_PREVIOUS_RELEASE;
  const previousWeb = process.env.MAISTER_BROWSER_AUTH_PREVIOUS_WEB;
  const args = [
    "--import",
    "tsx",
    "--import",
    "./scripts/_register-shim.mjs",
    "scripts/smoke-stage-d-web-replicas.ts",
    "--browser-authorization-only",
  ];

  if (release) args.push("--release-dir", release);
  if (previousRelease) args.push("--previous-release-dir", previousRelease);
  if (previousWeb) args.push("--previous-web-directory", previousWeb);
  let output: string;

  try {
    ({ stdout: output } = await exec(process.execPath, args, {
      timeout: 210_000,
      maxBuffer: 4 * 1024 * 1024,
    }));
  } catch (error) {
    // Emit only the fixture's named stage. Browser and subprocess diagnostics can carry protected material.
    const diagnostic = error as { stderr?: unknown };
    const safeStage =
      typeof diagnostic.stderr === "string" &&
      diagnostic.stderr
        .split("\n")
        .find((line) =>
          /^Error: Browser authorization qualification failed during [A-Za-z0-9 -]{1,140}$/u.test(
            line,
          ),
        );

    throw new Error(
      safeStage || "The production TLS browser authorization fixture failed",
    );
  }
  const evidence = output
    .split("\n")
    .find((line) =>
      line.startsWith(
        '{"evidence":"production-web-browser-host-authorization"',
      ),
    );

  expect(Boolean(evidence)).toBe(true);
  const report = JSON.parse(evidence!);

  expect(report).toMatchObject({
    acceptedSocketBrowserHandoff: true,
    keyboardApproval: true,
    forcedPasswordContinuation: true,
    oidcDenialRetry: true,
    wrongAccountRefused: true,
    restartedAfterAccountSignOut: true,
    rejectionCreatesNoEnrollment: true,
    connectorCrashBeforeReceipt: true,
    recoveryReplyDropped: true,
    recoveredThroughSecondReplica: true,
    freshAuthenticatedLeaseOnRestart: true,
    ownerAccountSuspensionRefused: true,
    projectOfferNavigation: true,
    russianScreen: true,
    protectedValuesRedacted: true,
    staleTabRefused: true,
    boundOidcReauthentication: true,
    approvedAndCommittedReload: true,
    ownedHosts: 1,
    offers: 0,
    grants: 0,
  });
  if (previousRelease) {
    expect(report).toMatchObject({
      previousArtifactRevision: expect.stringMatching(/^[a-f0-9]{40}$/u),
      previousReaderPreservedBrowserIdentity: true,
    });
  }
  if (previousWeb) {
    expect(report).toMatchObject({
      oldWebBuild: expect.stringMatching(/\S/u),
      newCliInvitationOnOldWeb: true,
    });
  }
  // Hosted CI collects the sanitized receipt and checks that this test ran.
  process.stdout.write(`${evidence}\n`);
});
