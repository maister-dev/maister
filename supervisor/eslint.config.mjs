import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig, globalIgnores } from "eslint/config";
import unusedImports from "eslint-plugin-unused-imports";
import typescriptEslint from "@typescript-eslint/eslint-plugin";
import prettierRecommended from "eslint-plugin-prettier/recommended";
import stylistic from "@stylistic/eslint-plugin";
import globals from "globals";
import tsParser from "@typescript-eslint/parser";
import { createNodeResolver, importX } from "eslint-plugin-import-x";

const supervisorTsExtensions = [".ts", ".cts", ".mts"];
const supervisorImportExtensions = [
  ...supervisorTsExtensions,
  ".js",
  ".cjs",
  ".mjs",
];
const supervisorTsconfigPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "tsconfig.json",
);

export default defineConfig([
  globalIgnores([
    "**/dist",
    "**/node_modules",
    "**/coverage",
    "**/*.config.js",
    "**/.DS_Store",
  ]),
  {
    extends: [prettierRecommended],

    plugins: {
      "unused-imports": unusedImports,
      "import-x": importX,
      "@typescript-eslint": typescriptEslint,
      "@stylistic": stylistic,
    },

    languageOptions: {
      globals: {
        ...globals.node,
      },

      parser: tsParser,
      ecmaVersion: 12,
      sourceType: "module",
    },

    settings: {
      "import-x/extensions": supervisorImportExtensions,
      "import-x/external-module-folders": [
        "node_modules",
        "node_modules/@types",
      ],
      "import-x/parsers": {
        "@typescript-eslint/parser": supervisorTsExtensions,
      },
      "import-x/resolver-next": [
        createNodeResolver({
          extensions: [...supervisorImportExtensions, ".json", ".node"],
          tsconfig: {
            configFile: supervisorTsconfigPath,
          },
        }),
      ],
    },

    files: ["**/*.ts"],

    rules: {
      "no-console": "warn",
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

          "newlines-between": "always",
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
    },
  },
  {
    files: [
      "src/host-state.ts",
      "src/host-state/**/*.ts",
      "src/http-api.ts",
      "src/http-api/**/*.ts",
      "src/prompt-confinement.ts",
      "src/runtime-objects.ts",
      "src/runtime-object-limits.ts",
      "src/managed-project-effect.ts",
      "src/managed-remote.ts",
      "src/prepare-owned-workspace.ts",
      "src/workspace-source.ts",
      "src/workspace-prepare-api.ts",
      "src/workspace-prepare/**",
      "src/git-policy.ts",
      "src/workspace-paths.ts",
    ],

    rules: {
      "import-x/no-cycle": ["error", { maxDepth: 8, ignoreExternal: true }],
    },
  },
]);
