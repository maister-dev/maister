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

const mcpTsExtensions = [".ts", ".cts", ".mts"];
const mcpImportExtensions = [...mcpTsExtensions, ".js", ".cjs", ".mjs"];
const mcpTsconfigPath = path.resolve(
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
      "import-x/extensions": mcpImportExtensions,
      "import-x/external-module-folders": [
        "node_modules",
        "node_modules/@types",
      ],
      "import-x/parsers": {
        "@typescript-eslint/parser": mcpTsExtensions,
      },
      "import-x/resolver-next": [
        createNodeResolver({
          extensions: [...mcpImportExtensions, ".json", ".node"],
          tsconfig: {
            configFile: mcpTsconfigPath,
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
    files: ["src/**/*.ts"],

    rules: {
      "import-x/no-cycle": ["error", { maxDepth: 8, ignoreExternal: true }],
    },
  },
]);
