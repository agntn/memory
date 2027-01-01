import { fileURLToPath } from "node:url";
import { defineBuildConfig } from "obuild/config";
import { registryMigrations } from "./migrations/index.ts";

export default defineBuildConfig({
  entries: [
    {
      /** One bundle, so the entries share one core instead of each shipping its own. */
      type: "bundle",
      input: [
        "./src/index.ts",
        "./src/cli.ts",
        "./src/tools.ts",
        "./src/mcp.ts",
        "./src/ai.ts",
        "./src/http.ts",
      ],
      /** No source maps: obuild's comment stripping leaves them blaming the wrong lines. */
      dts: { sourcemap: false },
      rolldown: {
        /** A deployed Worker has neither a checkout nor a migrations directory. */
        transform: {
          define: {
            "import.meta.bundled": "true",
            MEMORY_REGISTRY_MIGRATIONS: JSON.stringify(registryMigrations),
          },
        },
        resolve: {
          /** The executors load the package by name, and in here that name is the root entry. */
          alias: { "@agntn/memory": fileURLToPath(new URL("src/index.ts", import.meta.url)) },
        },
      },
    },
  ],
});
