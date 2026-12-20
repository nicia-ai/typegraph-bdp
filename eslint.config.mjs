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

const ENUM_RESTRICTION = {
  selector: "TSEnumDeclaration",
  message:
    "Use an `as const` tuple or object and derive the union type from it instead of a TypeScript enum.",
};

const CLASS_RESTRICTION_MESSAGE =
  "Prefer a factory function returning a Readonly object type instead of a class (Error subclasses are allowed).";

const GLOBAL_SYNTAX_RESTRICTIONS = [
  ENUM_RESTRICTION,
  {
    selector: "ClassDeclaration:not([superClass.name=/Error$/])",
    message: CLASS_RESTRICTION_MESSAGE,
  },
  {
    selector: "ExportDefaultDeclaration",
    message: "Use named exports instead of default exports.",
  },
];

// The Workers runtime reads its fetch handler from the default export and
// instantiates a Durable Object only from a class extending `DurableObject`.
const WORKER_ENTRY_SYNTAX_RESTRICTIONS = [
  ENUM_RESTRICTION,
  {
    selector:
      "ClassDeclaration:not([superClass.name=/Error$/]):not([superClass.name='DurableObject'])",
    message: CLASS_RESTRICTION_MESSAGE,
  },
];

// Files compiled against the Workers runtime types instead of Node's alone:
// the standalone Worker with the modules it shares with the control plane,
// and the control plane, which has its own generated Env.
const WORKER_FILES = [
  "src/worker.ts",
  "src/durable-scope.ts",
  "src/adapters/typegraph/durable-object.ts",
];
const CONTROL_PLANE_FILES = ["src/control-plane/**/*.ts"];
const WORKER_ENTRY_FILES = [
  "src/worker.ts",
  "src/control-plane/worker.ts",
  "src/control-plane/store.ts",
];

// The BDP core and the standalone Worker stay framework-free: only the control
// plane uses Hono, and nothing outside the control plane imports it.
const CONTROL_PLANE_FENCE = [
  {
    group: ["hono", "hono/*"],
    message: "Only src/control-plane/ may import Hono.",
  },
  {
    group: ["**/control-plane/*"],
    message: "BDP serving must not depend on the control plane.",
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
      "Avoid locale-dependent `localeCompare`. Use `compareCodeUnits` from `src/domain/compare.ts` for deterministic ordering.",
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
      "worker-configuration.d.ts",
      "worker-configuration.control-plane.d.ts",
      ".wrangler/**",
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

  {
    files: WORKER_FILES,
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: "./tsconfig.worker.json",
      },
    },
  },

  {
    files: CONTROL_PLANE_FILES,
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: "./tsconfig.control-plane.json",
      },
    },
  },

  {
    files: ["src/**/*.ts"],
    ignores: [...CONTROL_PLANE_FILES, "src/domain/**/*.ts"],
    rules: {
      "no-restricted-imports": ["error", { patterns: CONTROL_PLANE_FENCE }],
    },
  },

  {
    files: WORKER_ENTRY_FILES,
    rules: {
      "no-restricted-syntax": [
        "error",
        ...WORKER_ENTRY_SYNTAX_RESTRICTIONS,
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
            ...CONTROL_PLANE_FENCE,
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
      // Helpers named `expect*` assert on a reply, and count as assertions.
      "vitest/expect-expect": ["error", { assertFunctionNames: ["expect*"] }],
      "no-restricted-syntax": [
        "error",
        ...GLOBAL_SYNTAX_RESTRICTIONS,
        ...RAW_JSON_PARSE_RESTRICTION,
      ],
    },
  },
);
