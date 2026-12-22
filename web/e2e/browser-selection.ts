import type { SelectedBrowserSet } from "./browser-fixture-profiles.ts";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { browserFixtureProfile } from "./browser-fixture-profiles.ts";

const selection = z.object({
  count: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  owners: z.array(z.string()).nonempty(),
});

type Selection = z.infer<typeof selection>;
type BrowserSeed = "native" | "selected" | "spaces" | "standard" | "base";

const setup = "setup/auth.setup.ts";

export function selectBrowserSeed(owners: readonly string[]): BrowserSeed {
  const scenarios = owners.filter((owner) => owner !== setup);
  const sets = scenarios.map((owner) => browserFixtureProfile(owner).seed);

  if (sets.includes("native")) {
    if (scenarios.length !== 1 || !owners.includes(setup))
      throw new Error(
        "Run each native specialist spec separately with auth setup and an empty Run ledger",
      );

    return "native";
  }

  // The unauthenticated Chromium project deliberately omits auth.setup.
  if (
    scenarios.length > 0 &&
    scenarios.every(
      (owner) =>
        owner.startsWith("chromium/") &&
        browserFixtureProfile(owner).seed === "base",
    )
  )
    return "base";
  if (!owners.includes(setup) || scenarios.length === 0) return "standard";
  if (sets.includes("standard")) return "standard";

  if (sets.includes("selected")) return "selected";

  return sets.includes("spaces") ? "spaces" : "base";
}

export function selectedBrowserSets(
  owners: readonly string[],
): SelectedBrowserSet[] {
  const seed = selectBrowserSeed(owners);

  if (seed === "standard" || seed === "native")
    throw new Error(`Cannot provision selected sets for ${seed} installation`);

  const selected = new Set<SelectedBrowserSet>();

  for (const owner of owners) {
    if (owner === setup) continue;
    const profile = browserFixtureProfile(owner);

    if (profile.seed === "selected" || profile.seed === "spaces") {
      for (const key of profile.reads) selected.add(key);
    }
  }

  return [...selected].sort();
}

const reporter = "./e2e/selection-reporter.ts";

export function selectionArguments(args: readonly string[]): {
  discovery: string[];
  execution: string[];
} {
  const filters: string[] = [];
  let requested = "list";

  for (let i = 0; i < args.length; i++) {
    const value = args[i];

    if (value === "--reporter") requested = args[++i];
    else if (value.startsWith("--reporter="))
      requested = value.slice("--reporter=".length);
    else filters.push(value);
  }
  if (!requested || requested.startsWith("--"))
    throw new Error("Expected a Playwright reporter");

  return {
    discovery: [...filters, "--list", "--reporter=" + reporter],
    execution: [...filters, "--reporter=" + requested + "," + reporter],
  };
}

async function readSelection(root: string, name: string): Promise<Selection> {
  return selection.parse(
    JSON.parse(await readFile(path.join(root, name), "utf8")),
  );
}

export async function readPlannedSets(
  root: string,
): Promise<SelectedBrowserSet[]> {
  return selectedBrowserSets(
    (await readSelection(root, "planned.json")).owners,
  );
}

export async function plannedSelection(
  root: string,
  launch: () => Promise<number>,
): Promise<Selection> {
  const code = await launch();

  if (code !== 0)
    throw new Error(`Playwright collection exited with code ${code}`);

  return readSelection(root, "planned.json");
}

export async function verifySelection(
  root: string,
  planned: Selection,
): Promise<void> {
  const actual = await readSelection(root, "selected.json");

  if (actual.digest !== planned.digest || actual.count !== planned.count)
    throw new Error(
      `Playwright selection changed after provisioning (${planned.count} planned, ${actual.count} selected)`,
    );
}
