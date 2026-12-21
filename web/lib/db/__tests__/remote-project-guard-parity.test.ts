import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const DB_DIR = join(__dirname, "..");
const MIGRATIONS_DIR = join(DB_DIR, "migrations");
const CANONICAL_DIR = join(DB_DIR, "canonical");

const migration0525 = readFileSync(
  join(MIGRATIONS_DIR, "0525_remote_project_guard_parity.sql"),
  "utf8",
);
const snapshot0525 = JSON.parse(
  readFileSync(join(MIGRATIONS_DIR, "meta/0525_snapshot.json"), "utf8"),
) as {
  tables: Record<
    string,
    {
      indexes: Record<string, { name: string; where?: string; isUnique?: boolean }>;
      foreignKeys: Record<string, { name: string; onDelete?: string }>;
      checkConstraints: Record<string, { name: string; value: string }>;
    }
  >;
};

describe("0525 remote project guard parity", () => {
  it("keeps every function redefined in 0525 byte-for-byte in sync with web/lib/db/canonical", () => {
    const fnPattern =
      /CREATE OR REPLACE FUNCTION public\.([a-z0-9_]+)\([^)]*\)[\s\S]*?\$function\$;/g;
    const matches = [...migration0525.matchAll(fnPattern)];
    const latestByName = new Map<string, string>();
    const migrationFiles = readdirSync(MIGRATIONS_DIR)
      .filter((file) => file.endsWith(".sql") && file >= "0525_")
      .sort();

    for (const file of migrationFiles) {
      const sqlText = readFileSync(join(MIGRATIONS_DIR, file), "utf8");

      for (const candidate of sqlText.matchAll(fnPattern)) {
        latestByName.set(candidate[1], candidate[0]);
      }
    }

    expect(matches.length).toBe(16);
    for (const match of matches) {
      const name = match[1];
      const canonical = readFileSync(
        join(CANONICAL_DIR, `${name}.sql`),
        "utf8",
      );
      const latest = latestByName.get(name) ?? match[0];

      expect(canonical, `${name}.sql`).toBe(`${latest}\n`);
    }
  });

  it("keeps _triggers.sql sorted and synced with all 0525 trigger additions and DELETE extensions", () => {
    const triggerLines = readFileSync(join(CANONICAL_DIR, "_triggers.sql"), "utf8")
      .trim()
      .split("\n");

    const parsed = triggerLines.map((line) => {
      const m = line.match(/CREATE (?:CONSTRAINT )?TRIGGER (\S+) .* ON (\S+) /);
      expect(m, line).not.toBeNull();
      return { name: m![1], table: m![2], line };
    });

    for (let i = 1; i < parsed.length; i++) {
      const prev = parsed[i - 1];
      const curr = parsed[i];
      const inOrder =
        prev.table < curr.table ||
        (prev.table === curr.table && prev.name < curr.name);
      expect(
        inOrder,
        `${prev.table}.${prev.name} must sort before ${curr.table}.${curr.name}`,
      ).toBe(true);
    }

    const byKey = new Map(parsed.map((p) => [`${p.table}.${p.name}`, p.line]));
    expect(
      byKey.get("public.project_flow_link_publications.check_project_flow_link_publications_writer"),
    ).toContain("BEFORE INSERT OR DELETE OR UPDATE");
    expect(
      byKey.get("public.project_dependency_setup_receipts.check_project_dependency_setup_receipts_writer"),
    ).toContain("BEFORE INSERT OR DELETE OR UPDATE");
    expect(
      byKey.get("public.project_dependency_setup_receipts.dependency_setup_owner_guard"),
    ).toContain("BEFORE INSERT OR DELETE OR UPDATE");
    for (const [table, trigger] of [
      ["public.execution_host_read_relays", "execution_host_read_relays_multi_window_writer_trg"],
      ["public.execution_runtime_objects", "execution_runtime_objects_scratch_input_writer_trg"],
      ["public.scratch_attachments", "scratch_attachments_input_delivery_writer_trg"],
      ["public.scratch_runs", "scratch_runs_input_delivery_writer_trg"],
      ["public.scratch_turn_input_bytes", "scratch_turn_input_bytes_writer_trg"],
      ["public.scratch_turn_input_captures", "scratch_turn_input_captures_01_writer_trg"],
      ["public.scratch_turn_input_items", "scratch_turn_input_items_01_writer_trg"],
    ] as const) {
      expect(byKey.get(`${table}.${trigger}`), `${table}.${trigger}`).toContain(
        "BEFORE INSERT OR DELETE OR UPDATE",
      );
    }
  });

  it("matches expected snapshot FKs, indexes, and checks for X06-2/4/5/11, T19-1/6, T20-4/6", () => {
    const captures = snapshot0525.tables["public.retained_workspace_captures"];
    expect(
      captures.foreignKeys["retained_workspace_captures_assignment_id_execution_assignments_id_fk"]
        ?.onDelete,
    ).toBe("cascade");
    expect(
      captures.foreignKeys["retained_workspace_captures_object_id_execution_runtime_objects_id_fk"]
        ?.onDelete,
    ).toBe("cascade");
    expect(
      captures.foreignKeys["retained_workspace_captures_workspace_id_workspaces_id_fk"]?.onDelete,
    ).toBe("cascade");
    expect(
      captures.foreignKeys["retained_workspace_captures_execution_host_id_execution_hosts_id_fk"]
        ?.onDelete,
    ).toBe("restrict");
    for (const idx of [
      "retained_capture_physical_pending",
      "retained_capture_run",
      "retained_capture_object",
      "retained_capture_assignment",
      "retained_capture_actor",
      "retained_capture_host",
    ]) {
      expect(captures.indexes[idx], idx).toBeDefined();
    }

    const setupReceipts = snapshot0525.tables["public.project_dependency_setup_receipts"];
    expect(setupReceipts.indexes["setup_host_resource"]?.where).toContain("status");
    expect(setupReceipts.indexes["setup_host_resource"]?.where).toContain("'running'");

    const hostOps = snapshot0525.tables["public.project_host_operations"];
    expect(hostOps.indexes["project_operation_due"]?.where).toContain("retired_at");
    expect(hostOps.indexes["project_operation_actor"]).toBeDefined();
    expect(hostOps.indexes["project_operation_host"]).toBeDefined();

    const intents = snapshot0525.tables["public.project_registration_intents"];
    expect(intents.indexes["project_registration_intent_host"]).toBeDefined();
    expect(intents.indexes["project_registration_intent_consent_owner"]).toBeDefined();
    expect(intents.indexes["project_registration_intent_committed_project"]).toBeDefined();

    const transfers = snapshot0525.tables["public.project_transfer_objects"];
    expect(transfers.indexes["project_transfer_project"]).toBeDefined();
    expect(transfers.indexes["project_transfer_registration_intent"]).toBeDefined();
    expect(transfers.indexes["project_transfer_host"]).toBeDefined();

    const workspaces = snapshot0525.tables["public.workspaces"];
    expect(workspaces.checkConstraints["workspaces_git_recovery_claim_exclusive"]).toBeDefined();

    // T19-6: four subsumed single-column ON DELETE CASCADE FKs removed
    expect(
      snapshot0525.tables["public.scratch_attachments"].foreignKeys[
        "scratch_attachments_message_id_run_messages_id_fk"
      ],
    ).toBeUndefined();
    expect(
      snapshot0525.tables["public.scratch_turn_input_captures"].foreignKeys[
        "scratch_turn_input_captures_message_id_run_messages_id_fk"
      ],
    ).toBeUndefined();
    expect(
      snapshot0525.tables["public.scratch_turn_input_items"].foreignKeys[
        "scratch_turn_input_items_capture_id_scratch_turn_input_captures_id_fk"
      ],
    ).toBeUndefined();
    expect(
      snapshot0525.tables["public.scratch_turn_input_bytes"].foreignKeys[
        "scratch_turn_input_bytes_item_id_scratch_turn_input_items_id_fk"
      ],
    ).toBeUndefined();
  });

  it("uses NOT VALID + VALIDATE CONSTRAINT for existing-table CHECK/FK additions in 0506..0525 and caps 0510 backfill", () => {
    const checkedMigrations = [
      "0506_stage_d_multi_window_relay.sql",
      "0509_scratch_input_composite_ownership.sql",
      "0520_scratch_provisional_tombstones.sql",
      "0523_scratch_input_writer_guards.sql",
      "0525_remote_project_guard_parity.sql",
    ];
    for (const file of checkedMigrations) {
      const content = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      const addConstraints = [
        ...content.matchAll(
          /ALTER TABLE "[^"]+" ADD CONSTRAINT "([^"]+)" (?:CHECK|FOREIGN KEY)[\s\S]*?;/g,
        ),
      ];
      expect(addConstraints.length, file).toBeGreaterThan(0);
      for (const match of addConstraints) {
        expect(match[0], `${file}:${match[1]}`).toContain("NOT VALID;");
        expect(content, `${file}:${match[1]}`).toContain(
          `VALIDATE CONSTRAINT "${match[1]}";`,
        );
      }
    }

    const migration0510 = readFileSync(
      join(MIGRATIONS_DIR, "0510_retained_workspace_fences.sql"),
      "utf8",
    );
    expect(migration0510).toContain("<= 9007199254740991");
  });
});
