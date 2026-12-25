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
    // R4 presentation-to-persistence boundary guard (expanded per phase):
    // Presentation pages, layouts, components and route actions call typed
    // query/domain modules rather than constructing Drizzle/SQL queries or
    // importing the database client directly. Type-only schema imports stay allowed.
    files: [
      "app/(app)/agents/page.tsx",
      "app/(app)/mcps/page.tsx",
      "app/(app)/settings/page.tsx",
      "app/(app)/settings/specialists/page.tsx",
      "app/(app)/specialist-assignments/*/page.tsx",
      "app/(app)/account/actions.ts",
      "app/(app)/projects/*/tasks/*/page.tsx",
      "app/(app)/projects/*/brain/proposals/*/draft/page.tsx",
      "app/(app)/product/discussions/*/page.tsx",
      "app/(app)/product/projects/*/new/page.tsx",
      "app/(app)/knowledge/results/*/*/page.tsx",
      "app/(app)/spaces/*/initiatives/*/page.tsx",
      "app/(app)/work/scratch-runs/*/lesson-sources/*/page.tsx",
      "app/(app)/runs/*/layout.tsx",
      "app/(app)/scratch-runs/*/layout.tsx",
      "components/agents/project-agents-panel.tsx",
      "components/board/panels/settings-panel.tsx",
      "components/board/panels/repo-files-panel.tsx",
      "components/runs/run-file-pane.tsx",
      "components/brain/knowledge-view.tsx",
      "components/brain/run-knowledge-navigation.tsx",
      "components/runs/run-autonomous-decisions.tsx",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "drizzle-orm",
              message:
                "R4 boundary: move Drizzle queries into a server-only module under lib/queries/ or the owning domain under lib/.",
            },
            {
              name: "@/lib/db/client",
              message:
                "R4 boundary: presentation modules must call typed server queries/services instead of importing getDb() directly.",
            },
            {
              name: "@/lib/db/schema",
              allowTypeImports: true,
              message:
                "R4 boundary: only `import type` from @/lib/db/schema is permitted in presentation modules; move table queries into lib/queries/ or lib/<domain>/.",
            },
          ],
          patterns: [
            {
              group: ["drizzle-orm/*"],
              message:
                "R4 boundary: move Drizzle queries into a server-only module under lib/queries/ or the owning domain under lib/.",
            },
          ],
        },
      ],
    },
  },
  {
    // Check both static and dynamic imports up to eight edges. Some modules
    // still reach outer dispatchers on longer paths across domains.
    files: [
      "lib/queries/platform-agents.ts",
      "lib/queries/platform-mcp-servers.ts",
      "lib/queries/platform-settings.ts",
      "lib/queries/task-detail-page.ts",
      "lib/queries/scratch-run-layout.ts",
      "lib/queries/project-settings-panel.ts",
      "lib/queries/run-detail/**",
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
    // Agent launch leaves can reach the scheduler through other domains.
    // Even one such return path beyond the usual depth cap breaks isolation.
    files: [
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
]);
