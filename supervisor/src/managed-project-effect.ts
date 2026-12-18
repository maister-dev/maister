import type {
  ProjectConfigCommand,
  ProjectLookup,
  ProjectMutation,
} from "../../runtime/execution-host-project-operation";
import type { checkoutSnapshot } from "./managed-remote";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalCommandJson } from "../../runtime/command-json";
import {
  projectLookup,
  readConfigCommit,
  readConfigPush,
  readProjectMutation,
  isAcquisition,
} from "../../runtime/execution-host-project-operation";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";
import { privateDirectory } from "./prepare-owned-workspace";
import { SupervisorError } from "./types";

export type CheckoutState = Awaited<ReturnType<typeof checkoutSnapshot>>;
type Effect =
  | {
      kind: "config_commit";
      claim: Extract<ProjectConfigCommand, { projection: unknown }>;
      commit: string;
    }
  | {
      kind: "config_push";
      claim: Extract<ProjectConfigCommand, { commit: string }>;
    }
  | {
      kind: "remote_mutation";
      claim: ProjectMutation;
      before: CheckoutState | null;
    };

function unverified(): never {
  throw new SupervisorError(
    "PRECONDITION",
    "Project effect requires the original checkout proof",
  );
}
async function effectFile(root: string, key: ProjectLookup) {
  return join(await privateDirectory(root, "project-effects"), key.operationId);
}
export async function readProjectEffect(
  root: string,
  key: ProjectLookup,
): Promise<Effect | null> {
  const path = await effectFile(root, key);
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return null;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 65536) unverified();
    const record = JSON.parse(await file.readFile("utf8")) as Effect;
    if (
      canonicalCommandJson(projectLookup(record.claim)) !==
      canonicalCommandJson(projectLookup(key))
    )
      unverified();
    switch (record.kind) {
      case "config_commit":
        if (!GIT_OBJECT_ID.test(record.commit)) unverified();
        return { ...record, claim: readConfigCommit(record.claim) };
      case "config_push":
        return { ...record, claim: readConfigPush(record.claim) };
      case "remote_mutation": {
        const claim = readProjectMutation(record.claim);
        if (record.before === null) {
          if (!isAcquisition(claim)) unverified();
          return { ...record, claim };
        }
        const { snapshot, ...before } = record.before;
        if (
          snapshot !==
            workspaceEvidenceDigest(["managed-checkout.v1", before]) ||
          ("snapshot" in claim && snapshot !== claim.snapshot)
        )
          unverified();
        return { ...record, claim };
      }
      default:
        unverified();
    }
  } finally {
    await file.close();
  }
}

/** Preserve the reviewed pre-image before any Git change. A retry can only reuse it. */
export async function recordProjectEffect(
  root: string,
  effect: Effect,
): Promise<void> {
  const target = await effectFile(root, effect.claim);
  const tmp = target + "." + randomUUID();
  const json = canonicalCommandJson(effect);
  try {
    await writeFile(tmp, json, { flag: "wx", mode: 0o600, flush: true });
    try {
      await link(tmp, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (
        canonicalCommandJson(await readProjectEffect(root, effect.claim)) !==
        json
      )
        unverified();
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function retireProjectEffect(
  root: string,
  key: ProjectLookup,
): Promise<void> {
  await rm(await effectFile(root, key), { force: true });
}
