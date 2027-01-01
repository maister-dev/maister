import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig, globalIgnores } from "eslint/config";
import unusedImports from "eslint-plugin-unused-imports";
import typescriptEslint from "@typescript-eslint/eslint-plugin";
import prettierRecommended from "eslint-plugin-prettier/recommended";
import stylistic from "@stylistic/eslint-plugin";
import perfectionist from "eslint-plugin-perfectionist";
import globals from "globals";
import tsParser from "@typescript-eslint/parser";
import next from "@next/eslint-plugin-next";
import react from "eslint-plugin-react-x";
import reactDom from "eslint-plugin-react-dom";
import reactJsx from "eslint-plugin-react-jsx";
import reactHooks from "eslint-plugin-react-hooks";
import jsxA11y from "eslint-plugin-jsx-a11y-x";
import { createNodeResolver, importX } from "eslint-plugin-import-x";

const webTsExtensions = [".ts", ".tsx", ".cts", ".mts"];
const webImportExtensions = [
  ...webTsExtensions,
  ".js",
  ".jsx",
  ".cjs",
  ".mjs",
];
const webTsconfigPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "tsconfig.json",
);

const cronerRestriction = {
  name: "croner",
  message:
    "Import cron helpers from @/lib/run-schedules/cron — croner is wrapped (ADR-071).",
};

const librarianGovernedImports = {
  "conversation.ts": ["brain/injected-memory-read"],
  "disclosed-context.ts": ["brain/knowledge-restrictions"],
  "history-search.ts": ["brain/knowledge-disclosure"],
  "knowledge-card-effects.ts": [
    "agent-memory-vault/source-redaction-fence",
    "agent-memory-vault/limits",
    "agent-memory-vault/store",
    "brain/guard",
    "brain/knowledge-access",
    "brain/knowledge-disclosure",
    "brain/knowledge-proposals",
    "brain/knowledge-reference",
    "brain/knowledge-restrictions",
    "brain/knowledge-types",
    "brain/proposals",
  ],
  "knowledge-card-types.ts": [
    "agent-memory-vault/commands",
    "brain/knowledge-write-types",
  ],
  "read-models.ts": ["brain/knowledge-restrictions"],
  "retrieval.ts": ["brain/ambient-context", "brain/hybrid-search"],
  "runtime.ts": ["brain/ambient-context", "brain/knowledge-disclosure"],
  "vault-routes.ts": [
    "agent-memory-vault/commands",
    "agent-memory-vault/http",
    "agent-memory-vault/index-route",
    "agent-memory-vault/view",
  ],
  "vaults.ts": [
    "agent-memory-vault/cutover",
    "agent-memory-vault/installation-access",
    "agent-memory-vault/project-access",
    "agent-memory-vault/store",
    "brain/knowledge-disclosure",
  ],
  "view.ts": ["brain/injected-memory-read"],
};

function librarianImportRule(allowed = []) {
  return [
    "error",
    {
      paths: [
        cronerRestriction,
        {
          name: "@/lib/supervisor-client",
          message: "Use the execution-host client for supervisor access.",
        },
        {
          name: "@/lib/execution-host/import-maintenance",
          message: "Historical import maintenance is operator-only.",
        },
      ],
      patterns: [
        {
          group: [
            "**/brain/**",
            "**/agent-memory-vault/**",
            "**/agents/memory-store",
            ...allowed.map((source) => `!@/lib/${source}`),
          ],
          message:
            "Use the explicit ADR-213 authority boundary for shared knowledge. Personal librarian memory stays separate.",
        },
      ],
    },
  ];
}

const presentationFiles = ["app/(app)/**/*.{ts,tsx}", "components/**/*.{ts,tsx}"];
const presentationRestrictions = [
  {
    group: ["drizzle-orm", "drizzle-orm/**"],
    message: "Move Drizzle queries to the owning server module.",
  },
  {
    regex: "(?:^|/)lib/db/schema(?:/|\\.|$)",
    allowTypeImports: true,
    message: "Presentation modules can import only types from the database schema.",
  },
];
const dbClientRestriction = {
  regex: "(?:^|/)lib/db/client(?:\\.[cm]?[jt]s)?$",
  message: "Call a server query or domain service instead of importing the database client.",
};

// Freeze actual route names. A glob here would exempt new siblings too.
const forwardingRoutes = [
  "app/(app)/activity/page.tsx",
  "app/(app)/admin/execution-host/page.tsx",
  "app/(app)/connect-computer/page.tsx",
  "app/(app)/inbox/page.tsx",
  "app/(app)/knowledge/[recordId]/correct/page.tsx",
  "app/(app)/knowledge/[recordId]/page.tsx",
  "app/(app)/knowledge/memory/page.tsx",
  "app/(app)/knowledge/memory/personal/[itemId]/page.tsx",
  "app/(app)/knowledge/memory/personal/page.tsx",
  "app/(app)/knowledge/memory/personal/review/[runId]/[cardId]/page.tsx",
  "app/(app)/knowledge/page.tsx",
  "app/(app)/knowledge/proposals/[proposalId]/page.tsx",
  "app/(app)/knowledge/proposals/new/page.tsx",
  "app/(app)/knowledge/reviews/page.tsx",
  "app/(app)/knowledge/witnesses/[witnessId]/page.tsx",
  "app/(app)/layout.tsx",
  "app/(app)/page.tsx",
  "app/(app)/product/page.tsx",
  "app/(app)/product/projects/[slug]/page.tsx",
  "app/(app)/product/projects/[slug]/requests/[intentId]/page.tsx",
  "app/(app)/product/shared/[runId]/page.tsx",
  "app/(app)/product/spaces/[spaceId]/initiatives/[initiativeId]/page.tsx",
  "app/(app)/product/spaces/[spaceId]/page.tsx",
  "app/(app)/projects/[slug]/page.tsx",
  "app/(app)/projects/new/consent/[intentId]/page.tsx",
  "app/(app)/projects/new/page.tsx",
  "app/(app)/projects/page.tsx",
  "app/(app)/runs/[runId]/page.tsx",
  "app/(app)/runs/page.tsx",
  "app/(app)/scratch-runs/[runId]/page.tsx",
  "app/(app)/settings/company-grants/new/page.tsx",
  "app/(app)/settings/company-grants/page.tsx",
  "app/(app)/settings/specialists/actions.ts",
  "app/(app)/spaces/[spaceId]/page.tsx",
  "app/(app)/specialist-assignments/actions.ts",
  "app/(app)/specialist-assignments/page.tsx",
  "app/(app)/work/runs/[runId]/asks/[requestId]/context/page.tsx",
  "app/(app)/work/runs/[runId]/decisions/page.tsx",
].map((route) => route.replaceAll("[", "[[]"));

export default defineConfig([
  globalIgnores([
    ".now/*",
    "**/*.css",
    "**/.changeset",
    "**/dist",
    "esm/*",
    "public/*",
    "tests/*",
    "scripts/*",
    "**/*.config.js",
    "**/.DS_Store",
    "**/node_modules",
    "**/coverage",
    "**/.next",
    "**/build",
    "!**/.commitlintrc.cjs",
    "!**/.lintstagedrc.cjs",
    "!**/jest.config.js",
    "!**/plopfile.js",
    "!**/react-shim.js",
    "!**/tsup.config.ts",
  ]),
  {
    extends: [prettierRecommended],

    plugins: {
      "@next/next": next,
      "react-x": react,
      "react-dom": reactDom,
      "react-jsx": reactJsx,
      "react-hooks": reactHooks,
      "jsx-a11y-x": jsxA11y,
      "import-x": importX,
      "unused-imports": unusedImports,
      "@typescript-eslint": typescriptEslint,
      "@stylistic": stylistic,
      perfectionist,
    },

    languageOptions: {
      globals: {
        ...Object.fromEntries(
          Object.entries(globals.browser).map(([key]) => [key, "off"]),
        ),
        ...globals.node,
      },

      parser: tsParser,
      ecmaVersion: 12,
      sourceType: "module",

      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
    },

    settings: {
      react: {
        version: "detect",
      },
      "import-x/extensions": webImportExtensions,
      "import-x/external-module-folders": [
        "node_modules",
        "node_modules/@types",
      ],
      "import-x/parsers": {
        "@typescript-eslint/parser": webTsExtensions,
      },
      "import-x/resolver-next": [
        createNodeResolver({
          extensions: [...webImportExtensions, ".json", ".node"],
          tsconfig: {
            configFile: webTsconfigPath,
          },
        }),
      ],
    },

    files: ["**/*.ts", "**/*.tsx"],

    rules: {
      ...reactHooks.configs.recommended.rules,
      ...jsxA11y.configs.recommended.rules,
      ...next.configs.recommended.rules,
      "react-x/no-direct-mutation-state": "error",
      "react-x/no-missing-key": "error",
      "react-x/no-missing-component-display-name": "error",
      "react-x/no-duplicate-key": "error",
      "react-x/no-unsafe-component-will-mount": "error",
      "react-x/no-unsafe-component-will-receive-props": "error",
      "react-x/no-unsafe-component-will-update": "error",
      "react-jsx/no-children-prop": "error",
      "react-jsx/no-comment-textnodes": "error",
      "react-dom/no-dangerously-set-innerhtml-with-children": "error",
      "react-dom/no-find-dom-node": "error",
      "react-dom/no-render-return-value": "error",
      "react-dom/no-unknown-property": "error",
      "react-dom/no-unsafe-target-blank": "error",
      "react-dom/no-void-elements-with-children": "error",
      "no-console": "warn",
      "react-hooks/exhaustive-deps": "off",
      "jsx-a11y-x/click-events-have-key-events": "warn",
      "jsx-a11y-x/interactive-supports-focus": "warn",
      "prettier/prettier": "warn",
      "no-unused-vars": "off",
      "unused-imports/no-unused-vars": "off",
      "unused-imports/no-unused-imports": "warn",

      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          args: "after-used",
          ignoreRestSiblings: false,
          argsIgnorePattern: "^_.*?$",
          // `ignoreRestSiblings` stays false so a genuinely dead sibling is
          // still reported; the `_` prefix is the per-variable opt-in for the
          // omit-via-rest idiom (`const { a: _a, ...without } = x`), matching
          // how the same prefix already exempts arguments above.
          varsIgnorePattern: "^_.*?$",
        },
      ],

      "import-x/order": [
        "warn",
        {
          groups: [
            "type",
            "builtin",
            "object",
            "external",
            "internal",
            "parent",
            "sibling",
            "index",
          ],

          pathGroups: [
            {
              pattern: "~/**",
              group: "external",
              position: "after",
            },
          ],

          "newlines-between": "always",
        },
      ],

      "@stylistic/jsx-self-closing-comp": "warn",

      "perfectionist/sort-jsx-props": [
        "warn",
        {
          type: "alphabetical",
          order: "asc",
          ignoreCase: false,
          groups: ["reserved", "shorthand-prop", "unknown", "callback"],
          customGroups: [
            { groupName: "reserved", elementNamePattern: "^(children|key|ref|dangerouslySetInnerHTML)$" },
            { groupName: "callback", elementNamePattern: "^on[A-Z]" },
          ],
        },
      ],

      "@stylistic/padding-line-between-statements": [
        "warn",
        {
          blankLine: "always",
          prev: "*",
          next: "return",
        },
        {
          blankLine: "always",
          prev: ["const", "let", "var"],
          next: "*",
        },
        {
          blankLine: "any",
          prev: ["const", "let", "var"],
          next: ["const", "let", "var"],
        },
      ],

      "no-restricted-imports": [
        "error",
        {
          paths: [
            cronerRestriction,
            {
              name: "@/lib/supervisor-client",
              message:
                "ADR-166: domain code addresses execution through @/lib/execution-host (BoundClient / HostAdminClient); the supervisor wire is fenced to lib/execution-host/**.",
            },
            {
              name: "@/lib/execution-host/import-maintenance",
              message:
                "S4.3: the historical-import maintenance protocol is an operator-only surface on a Unix socket. Only the import CLI under scripts/ may speak it; it is deliberately absent from createExecutionHosts().",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["lib/librarian/**"],
    rules: {
      "no-restricted-imports": librarianImportRule(),
    },
  },
  ...Object.entries(librarianGovernedImports).map(([file, allowed]) => ({
    files: [`lib/librarian/${file}`],
    rules: {
      "no-restricted-imports": librarianImportRule(allowed),
    },
  })),
  {
    // ADR-166 D10: the local-direct transport, the test doubles and the test
    // suites (module mocks by path) are the only places the wire may be named.
    files: [
      "lib/execution-host/**",
      "lib/supervisor-client.ts",
      "test-support/**",
      "e2e/**",
      "**/__tests__/**",
    ],

    rules: {
      "no-restricted-imports": ["error", { paths: [cronerRestriction] }],
    },
  },
  {
    files: ["lib/run-schedules/cron.ts"],

    rules: {
      "no-restricted-imports": "off",
    },
  },
  {
    files: presentationFiles,
    ignores: ["**/__tests__/**"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: presentationRestrictions },
      ],
    },
  },
  {
    files: presentationFiles,
    ignores: ["**/__tests__/**", ...forwardingRoutes],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [...presentationRestrictions, dbClientRestriction] },
      ],
    },
  },
  {
    // Check both static and dynamic imports up to eight edges. Some modules
    // still reach outer dispatchers on longer paths across domains.
    files: [
      "lib/queries/**",
      "lib/agents/project-agents-view.ts",
      "lib/brain/proposal-draft-view.ts",
      "lib/spaces/discussion-page-view.ts",
      "lib/spaces/initiative-page-view.ts",
      "lib/product-workspace/conversation-draft-view.ts",
      "lib/run-results/retained-result-view.ts",
      "lib/knowledge-learning/scratch-evidence-view.ts",
      "lib/runs/file-pane-read.ts",
      "lib/execution-host/grant-eligibility-sql.ts",
      "lib/specialist-assignments/settings-view.ts",
      "lib/specialist-assignments/detail-page-view.ts",
      "lib/worktree.ts",
      "lib/worktree/**",
      "lib/db/schema.ts",
      "lib/db/schema/**",
      "lib/agents/retry-types.ts",
      "lib/agents/admission-types.ts",
      "lib/agents/profile-mcp.ts",
      "lib/agents/retry-preparation.ts",
      "lib/services/hitl.ts",
      "lib/services/hitl/**",
      "lib/scratch-runs/pending-recovery.ts",
      "lib/runs/promote/types.ts",
      "lib/runs/promote/shared-tree.ts",
      "lib/workbench-git/publication.ts",
      "lib/workbench-lifecycle/types.ts",
      "lib/workbench-lifecycle/db.ts",
      "lib/workbench-lifecycle/policy.ts",
      "lib/workbench-lifecycle/context.ts",
      "lib/workbench-lifecycle/budget-park.ts",
      "lib/flows/graph/runner/types.ts",
      "lib/flows/graph/runner/graph-utils.ts",
      "lib/flows/graph/runner/capabilities.ts",
      "lib/flows/graph/runner/output-repair-state.ts",
      "lib/flows/graph/runner/output-repair-turn.ts",
      "lib/flows/graph/runner/output-repair-loop.ts",
      "lib/flows/graph/gate-prompt-key.ts",
      "lib/librarian/reset.ts",
      "lib/librarian/turn-recovery.ts",
      "lib/librarian/turn-stop.ts",
      "lib/spaces/discussion-access.ts",
      "lib/spaces/conversations.ts",
      "lib/spaces/proposals.ts",
      "lib/brain/injected-memory-read.ts",
      "lib/execution-host/receipt-primitives.ts",
      "lib/execution-host/agent-pause-source.ts",
      "lib/execution-host/agent-permission-handoff.ts",
      "lib/execution-host/command-receipt.ts",
      "lib/execution-host/deliverer-policy.ts",
      "lib/execution-host/events/ingest.ts",
      "lib/execution-host/events/outbound-delivery.ts",
      "lib/execution-host/permission-handoff-evidence.ts",
      "lib/execution-host/permission-handoff-source.ts",
      "lib/execution-host/prompt-host-span.ts",
      "lib/execution-host/prompt-owners.ts",
      "lib/execution-host/prompt-span-pages.ts",
      "lib/execution-host/shared-media-locations.ts",
      "lib/execution-host/transports/local-direct.ts",
      "lib/execution-host/transports/wss-read-relay.ts",
      "lib/execution-host/transports/wss-read-relay/**",
      "lib/execution-host/client/types.ts",
      "lib/execution-host/client/host-admin.ts",
      "lib/execution-host/workspace-prep-predicates.ts",
      "lib/supervisor-client.ts",
      "lib/scheduler/lock.ts",
      "lib/scheduler/capacity.ts",
      "lib/agents/retry-digest.ts",
      "lib/agents/installation-limits.ts",
      "lib/tasks/launch-refusal.ts",
      "lib/runs/keepalive-limits.ts",
      "lib/runs/cost-sql.ts",
      "lib/flows/graph/cli-output-path.ts",
      "lib/tokens/bound-run-id.ts",
      "lib/scratch-runs/visibility-sql.ts",
      "lib/brain/knowledge-principal.ts",
      "lib/company/authority.ts",
      "lib/product-workspace/scratch-source-access.ts",
      "lib/execution-host/assignment-queries.ts",
      "lib/agents/continuation-observation.ts",
      "lib/librarian/turn-ref.ts",
      "lib/spaces/release-review-pin.ts",
      "lib/runs/dirty-summary.ts",
      "lib/local-packages/provenance.ts",
      "lib/tasks/primary-execution.ts",
      "lib/tasks/launch-dispatch-disposition.ts",
      "lib/agents/external-dispatch-guard.ts",
      "lib/knowledge-learning/task-decision-read.ts",
      "lib/agent-memory-vault/reviewed-principal.ts",
      "lib/agent-conversations/change-origin.ts",
      "lib/brain/promotion-source-authority.ts",
      "lib/agent-memory-vault/review.ts",
      "lib/queries/knowledge-memory-reviews.ts",
      "lib/tasks/execution-target-schema.ts",
      "lib/tasks/launch-handoff.ts",
      "lib/tasks/agent-attachment-digest.ts",
      "lib/tasks/host-owned-attempt-seed.ts",
      "lib/scheduler/attachment-capacity.ts",
      "lib/scheduler/attachment-capacity-sql.ts",
      "lib/scheduler/attachment-capacity-resolve.ts",
      "lib/execution-host/workspace-prepare-requests.ts",
      "lib/tasks/launch-intent-apply.ts",
      "lib/tasks/launch-intent-envelope.ts",
      "lib/tasks/launch-intent-tx-guards.ts",
      "lib/agents/project-link-mutations.ts",
      "lib/agents/project-link-update.ts",
      "lib/workbench-git/branch-continuation.ts",
    ],

    rules: {
      "import-x/no-cycle": [
        "error",
        {
          maxDepth: 8,
          ignoreExternal: true,
        },
      ],
    },
  },
  {
    // Guard the whole gateway and launch paths even beyond the usual depth cap.
    files: [
      "lib/execution-host/transports/wss-gateway.ts",
      "lib/execution-host/transports/wss-gateway/**",
      "lib/execution-host/project-admission.ts",
      "lib/execution-host/project-placement.ts",
      "lib/tasks/launch-parent-admission.ts",
      "lib/tasks/qualification-snapshot.ts",
      "lib/agents/trigger-source.ts",
      "lib/agents/workspace-paths.ts",
      "lib/agents/qualification-policy.ts",
      "lib/agents/launch-types.ts",
      "lib/agents/launch-runtime.ts",
      "lib/agents/facade-mcp.ts",
      "lib/agents/workspace-ref.ts",
    ],
    rules: {
      "import-x/no-cycle": ["error", { ignoreExternal: true }],
    },
  },
  {
    // Outer dispatchers may load Scratch lazily. Returning to its facade
    // from inside the package would also bypass the static cycle check.
    files: ["lib/scratch-runs/*.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            'ImportExpression[source.value="./service"], ImportExpression[source.value="@/lib/scratch-runs/service"]',
          message: "Use the Scratch owner directly or inject its callback.",
        },
      ],
    },
  },
  {
    // Enforce zero static import cycles on facades and modules reached via
    // intentional outer dynamic `await import(...)` dispatchers (e.g.
    // scheduler/recovery/gc/sync-target/runs-stop/runner), tracked for R3.
    files: [
      "lib/agents/installation-run-authority.ts",
      "lib/agents/launch.ts",
      "lib/agents/workspace-ref-local.ts",
      "lib/agents/admission.ts",
      "lib/agents/admission-worktree.ts",
      "lib/agents/admission-persist.ts",
      "lib/agents/session-driver.ts",
      "lib/agents/session-retained-turn.ts",
      "lib/agents/session-consensus-draft.ts",
      "lib/agents/session-prompt-assembly.ts",
      "lib/agents/session-workspace-prep.ts",
      "lib/agents/session-consumer.ts",
      "lib/agents/interactive-turns.ts",
      "lib/agents/execution-binding.ts",
      "lib/agents/persistent-park.ts",
      "lib/agents/external-dispatch-guard.ts",
      "lib/agents/prompt-builder.ts",
      "lib/agents/flow-agent-launch.ts",
      "lib/agents/external-launch.ts",
      "lib/agents/flow-launch-authority.ts",
      "lib/scratch-runs/service.ts",
      "lib/scratch-runs/service-types.ts",
      "lib/scratch-runs/ambient-service.ts",
      "lib/scratch-runs/crash-and-retry.ts",
      "lib/scratch-runs/branch-publish.ts",
      "lib/scratch-runs/project-launch-helpers.ts",
      "lib/scratch-runs/project-launch-persist.ts",
      "lib/scratch-runs/project-launch-local.ts",
      "lib/scratch-runs/project-launch.ts",
      "lib/scratch-runs/local-package-assistant.ts",
      "lib/scratch-runs/message-steer.ts",
      "lib/scratch-runs/message-append.ts",
      "lib/scratch-runs/queued-dispatch.ts",
      "lib/scratch-runs/lifecycle-control.ts",
      "lib/scratch-runs/idle-resume.ts",
      "lib/scratch-runs/owned-create-dispatch.ts",
      "lib/scratch-runs/package-turn.ts",
      "lib/scratch-runs/events.ts",
      "lib/scratch-runs/prompt-owner.ts",
      "lib/scratch-runs/prompt-assembly.ts",
      "lib/scratch-runs/create-continuation.ts",
      "lib/scratch-runs/create-recovery.ts",
      "lib/scratch-runs/dispatch-recovery.ts",
      "lib/scratch-runs/question-facade.ts",
      "lib/runs/promote.ts",
      "lib/runs/promote/addressed.ts",
      "lib/runs/promote/branch-continuation-pr.ts",
      "lib/runs/promote/branch-continuation-resolve.ts",
      "lib/runs/promote/merge-delivery.ts",
      "lib/runs/promote/pull-request.ts",
      "lib/runs/promote/queries.ts",
      "lib/runs/promote/scratch.ts",
      "lib/runs/promote/workspace-flow.ts",
      "lib/runs/stop.ts",
      "lib/workbench-lifecycle/service.ts",
      "lib/workbench-lifecycle/addressed-disposal.ts",
      "lib/workbench-lifecycle/claims.ts",
      "lib/workbench-lifecycle/deps.ts",
      "lib/workbench-lifecycle/git-ops.ts",
      "lib/workbench-lifecycle/orchestrator-cascade.ts",
      "lib/workbench-lifecycle/removal.ts",
      "lib/workbench-lifecycle/stop.ts",
      "lib/workbench-lifecycle/stop-dispose.ts",
      "lib/workbench-git/publication.ts",
      "lib/execution-host/client.ts",
      "lib/execution-host/client/bound-*.ts",
      "lib/execution-host/client/context.ts",
      "lib/execution-host/create-intent.ts",
      "lib/execution-host/default-transport.ts",
      "lib/execution-host/events/session-content.ts",
      "lib/execution-host/prompt-evidence.ts",
      "lib/execution-host/prompt-output.ts",
      "lib/execution-host/runtime-objects.ts",
      "lib/execution-host/workspace-prepare-recovery.ts",
      "lib/execution-host/workspace-prepare-capacity.ts",
      "lib/execution-host/workspace-prepare-dispatch.ts",
      "lib/execution-host/workspace-prepare-receipts.ts",
      "lib/flows/graph/prompt-owner.ts",
      "lib/flows/graph/prompt-permission.ts",
      "lib/flows/graph/runner-graph.ts",
      "lib/flows/graph/runner/admission.ts",
      "lib/flows/graph/runner/attempt-lifecycle.ts",
      "lib/flows/graph/runner/hitl.ts",
      "lib/flows/graph/runner/node-action.ts",
      "lib/flows/graph/runner/post-action.ts",
      "lib/flows/graph/runner/post-action-artifacts.ts",
      "lib/flows/graph/runner/terminal.ts",
      "lib/flows/graph/runner/transitions.ts",
    ],

    rules: {
      "import-x/no-cycle": [
        "error",
        {
          ignoreExternal: true,
          allowUnsafeDynamicCyclicDependency: true,
        },
      ],
    },
  },
  {
    files: [
      "lib/scheduler/promotion-choose.ts",
      "lib/scheduler/promotion-choose-c1-c3.ts",
      "lib/scheduler/promotion-choose-c2.ts",
    ],
    rules: {
      "import-x/no-cycle": [
        "error",
        {
          maxDepth: 8,
          ignoreExternal: true,
          allowUnsafeDynamicCyclicDependency: true,
        },
      ],
    },
  },
]);
