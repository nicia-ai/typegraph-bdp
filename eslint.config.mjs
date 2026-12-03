// @ts-check
import eslint from "@eslint/js";
import vitest from "@vitest/eslint-plugin";
import configPrettier from "eslint-config-prettier";
import simpleImportSort from "eslint-plugin-simple-import-sort";
import tseslint from "typescript-eslint";

// ---------------------------------------------------------------------------
// Composable AST guardrail groups
// ---------------------------------------------------------------------------
// ESLint flat config replaces `no-restricted-syntax` arrays rather than
// merging them across matching blocks. Define each group once and compose
// them explicitly so per-file exemptions never silently drop base rules.

const GLOBAL_SYNTAX_RESTRICTIONS = [
  {
    selector: "TSEnumDeclaration",
    message:
      "Use an `as const` tuple or object and derive the union type from it instead of a TypeScript enum.",
  },
  {
    selector: "ClassDeclaration:not([superClass.name=/Error$/])",
    message:
      "Prefer a factory function returning a Readonly object type instead of a class (Error subclasses are allowed).",
  },
  {
    selector: "ExportDefaultDeclaration",
    message: "Use named exports instead of default exports.",
  },
];

const RAW_JSON_PARSE_RESTRICTION = [
  {
    selector:
      "CallExpression[callee.object.name='JSON'][callee.property.name='parse']",
    message:
      "Use `parseJson` or `parseJsonWith` from `src/parsing.ts` and validate the result with a Zod schema.",
  },
];

const BARE_ERROR_RESTRICTION = [
  {
    selector: "ThrowStatement > NewExpression[callee.name='Error']",
    message:
      "Throw an `AppError` subclass with a kind from `ERROR_KINDS`, not a bare `Error`.",
  },
];

const LOCALE_DETERMINISM_RESTRICTIONS = [
  {
    selector: "CallExpression[callee.property.name='localeCompare']",
    message:
      "Avoid locale-dependent `localeCompare`. Use `compareCodePoints` from `src/domain/compare.ts` for deterministic ordering.",
  },
  {
    selector: "CallExpression[callee.property.name=/^toLocale/]",
    message:
      "Avoid locale-dependent `toLocale*` formatting in deterministic source code.",
  },
  {
    selector: "MemberExpression[object.name='Intl']",
    message:
      "Avoid host-locale `Intl` APIs in deterministic source code; isolate presentation formatting at UI edges.",
  },
];

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "coverage/**",
      "patterns/**",
      "scripts/**",
      "*.config.ts",
      "*.config.mjs",
    ],
  },

  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  configPrettier,

  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    linterOptions: {
      reportUnusedDisableDirectives: "error",
      reportUnusedInlineConfigs: "error",
    },
    plugins: {
      "simple-import-sort": simpleImportSort,
    },
    rules: {
      // Import & export hygiene
      "simple-import-sort/imports": "error",
      "simple-import-sort/exports": "error",
      "@typescript-eslint/consistent-type-imports": "error",

      // Type discipline (zero silent escapes)
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      "@typescript-eslint/consistent-type-assertions": [
        "error",
        { assertionStyle: "never" },
      ],
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        {
          "ts-expect-error": true,
          "ts-ignore": true,
          "ts-nocheck": true,
          "ts-check": false,
        },
      ],
      "@typescript-eslint/array-type": [
        "error",
        { default: "array", readonly: "generic" },
      ],
      "@typescript-eslint/switch-exhaustiveness-check": [
        "error",
        {
          requireDefaultForNonUnion: true,
          considerDefaultExhaustiveForUnions: false,
        },
      ],
      "@typescript-eslint/explicit-module-boundary-types": "error",
      "@typescript-eslint/strict-boolean-expressions": [
        "error",
        {
          allowString: false,
          allowNumber: false,
          allowNullableObject: false,
          allowNullableBoolean: false,
          allowNullableString: false,
          allowNullableNumber: false,
          allowAny: false,
        },
      ],
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        { allowNumber: true },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      "@typescript-eslint/no-shadow": "error",

      // Safety & readability
      eqeqeq: ["error", "always"],
      "no-param-reassign": "error",
      "no-restricted-syntax": ["error", ...GLOBAL_SYNTAX_RESTRICTIONS],
    },
  },

  // Source files: full deterministic guardrails + 500-line ceiling + no raw console.log
  {
    files: ["src/**/*.ts"],
    ignores: ["src/parsing.ts"],
    rules: {
      "max-lines": [
        "error",
        { max: 500, skipBlankLines: true, skipComments: true },
      ],
      "no-console": ["error", { allow: ["warn", "error"] }],
      "no-restricted-syntax": [
        "error",
        ...GLOBAL_SYNTAX_RESTRICTIONS,
        ...RAW_JSON_PARSE_RESTRICTION,
        ...BARE_ERROR_RESTRICTION,
        ...LOCALE_DETERMINISM_RESTRICTIONS,
      ],
    },
  },

  // Single owner of JSON.parse: exempts ONLY RAW_JSON_PARSE_RESTRICTION
  {
    files: ["src/parsing.ts"],
    rules: {
      "max-lines": [
        "error",
        { max: 500, skipBlankLines: true, skipComments: true },
      ],
      "no-console": ["error", { allow: ["warn", "error"] }],
      "no-restricted-syntax": [
        "error",
        ...GLOBAL_SYNTAX_RESTRICTIONS,
        ...BARE_ERROR_RESTRICTION,
        ...LOCALE_DETERMINISM_RESTRICTIONS,
      ],
    },
  },

  // Pure domain layer: zero runtime/Node imports, zero adapter imports
  {
    files: ["src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*"],
              message:
                "Pure domain modules must remain runtime-neutral and cannot import `node:*` modules.",
            },
            {
              group: ["**/adapters/*", "../adapters/*"],
              message:
                "Domain modules must not import adapters. Pass ports or data into pure domain functions instead.",
            },
          ],
        },
      ],
    },
  },

  // Tests: Vitest rules + same no-raw-JSON.parse & syntax standards
  {
    files: ["test/**/*.ts"],
    plugins: { vitest },
    rules: {
      ...vitest.configs.recommended.rules,
      // Table-driven suites name each test from the table.
      "vitest/valid-title": ["error", { allowArguments: true }],
      "no-restricted-syntax": [
        "error",
        ...GLOBAL_SYNTAX_RESTRICTIONS,
        ...RAW_JSON_PARSE_RESTRICTION,
      ],
    },
  },
);
