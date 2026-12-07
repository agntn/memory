import oxfmt from "@agntn/ox/oxfmt";
import oxlint from "@agntn/ox/oxlint";
import { defineConfig } from "vite-plus";

const [severity, options] = oxlint.rules["typescript/prefer-readonly-parameter-types"];

const readonlyParameterOptions = {
  ...options,
  allow: [
    ...options.allow,
    {
      from: "file" as const,
      name: [
        "AbortOptions",
        "AgentMemoryNamespaceBinding",
        "AgentMemoryProfileBinding",
        "CloudflareAccount",
        "CloudflareAccountOptions",
        "CloudflareHttpClient",
        "CloudflareHttpOptions",
        "CloudflareMemoryOptions",
        "CloudflareNamespaceListOptions",
        "CloudflareProfileListOptions",
        "GetParams",
        "IngestOptions",
        "IngestParams",
        "ListOptions",
        "ListParams",
        "Memory",
        "MemoryMessage",
        "MemoryMigrationErrorOptions",
        "MemoryMigrationOptions",
        "MemoryMigrationResult",
        "MemoryMigrationRoute",
        "MemoryParams",
        "MemoryProfile",
        "MemoryToolResult",
        "MemoryToolSpec",
        "MigratedMemory",
        "MigrateParams",
        "MigrationRead",
        "MigrationStop",
        "MigrationStep",
        "MnemopiClient",
        "MnemopiMemoryOptions",
        "NamespaceListParams",
        "NamespaceParams",
        "ProfileListParams",
        "ProfileParams",
        "RecallCandidate",
        "RecallOptions",
        "RecallParams",
        "RecallResult",
        "RecallVisibilityParams",
        "RememberInput",
        "RememberParams",
        "RemovedCount",
        "RenderedToolResult",
        "RenderOptions",
        "SessionParams",
        "StatusLine",
        "StatusTheme",
        "SummaryOptions",
        "SummaryParams",
        "SupersedeCopyParams",
        "SupersedeParams",
      ],
    },
    {
      from: "lib" as const,
      name: ["Date", "RequestInit"],
    },
    {
      from: "package" as const,
      name: [
        "AbortOptions",
        "CloudflareAccountOptions",
        "CloudflareMemoryOptions",
        "IngestOptions",
        "ListOptions",
        "Memory",
        "MemoryMessage",
        "MemoryProfile",
        "RecallCandidate",
        "RecallOptions",
        "RecallResult",
        "RememberInput",
        "SummaryOptions",
      ],
      package: "@agntn/memory",
    },
    {
      from: "package" as const,
      name: ["RequestInit", "Response"],
      package: "undici-types",
    },
    {
      from: "package" as const,
      name: ["ToolCallContext"],
      package: "@agntn/tools",
    },
    {
      from: "package" as const,
      name: ["ExtensionContext", "ToolDefinition"],
      package: "@earendil-works/pi-coding-agent",
    },
    {
      from: "package" as const,
      name: ["ExtensionContext"],
      package: "@oh-my-pi/pi-coding-agent",
    },
  ],
};

/** Vite+ lints, formats and tests. obuild keeps the build: `vp pack` can't stub or write licenses. */
export default defineConfig({
  fmt: { ...oxfmt, ignorePatterns: ["dist", "coverage"] },
  lint: {
    ...oxlint,
    rules: {
      ...oxlint.rules,
      "typescript/prefer-readonly-parameter-types": [severity, readonlyParameterOptions],
    },
    overrides: [
      {
        /** Test fixtures use mutable host shapes and Vitest's intentionally `any` asymmetric matchers. */
        files: ["test/**/*.{ts,mjs}"],
        rules: {
          "jsdoc/require-param": "off",
          "jsdoc/require-param-description": "off",
          "jsdoc/require-param-name": "off",
          "jsdoc/require-returns": "off",
          "jsdoc/require-returns-description": "off",
          "jsdoc/require-returns-type": "off",
          "jsdoc/require-throws-type": "off",
          "jsdoc/require-yields-type": "off",
          "typescript/no-base-to-string": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/prefer-readonly-parameter-types": "off",
          "typescript/unbound-method": "off",
        },
      },
      {
        /** The packed smoke test loads an unpacked tarball dynamically, so JavaScript has no static package types. */
        files: ["test/eval-packed.mjs"],
        rules: {
          "typescript/no-unsafe-argument": "off",
          "typescript/no-unsafe-assignment": "off",
          "typescript/no-unsafe-call": "off",
          "typescript/no-unsafe-function-type": "off",
          "typescript/no-unsafe-member-access": "off",
          "typescript/no-unsafe-return": "off",
        },
      },
    ],
    ignorePatterns: ["dist", "coverage"],
  },
  test: {
    setupFiles: ["./test/setup.ts"],
    /** Inlined so the setup `execFile` mock reaches cf, not a contributor's real login. */
    server: { deps: { inline: ["@agntn/credentials"] } },
  },
});
