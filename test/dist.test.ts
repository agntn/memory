import { existsSync, globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";

const root = resolve(import.meta.dirname, "..");

describe("the built package", () => {
  /** A map that blames the wrong line is worse than none. */
  it.skipIf(!existsSync(join(root, "dist")))("ships no source maps", () => {
    const pointers = globSync("dist/**/*.{mjs,d.mts}", { cwd: root }).filter((file) =>
      readFileSync(join(root, file), "utf8").includes("sourceMappingURL"),
    );

    expect([...globSync("dist/**/*.map", { cwd: root }), ...pointers]).toEqual([]);
  });
});

/** An `import(` whose argument is anything but one whole string literal. */
const COMPUTED_IMPORT = /\bimport\(\s*(?!(["'])[^"'\n]*\1\s*[,)]|`[^`$]*`\s*[,)])(?=\S)/u;

describe("the source OMP loads", () => {
  /** Compiled OMP resolves bare imports only below a literal specifier; `cli.ts` runs under Node alone. */
  it("imports every module by a literal specifier", () => {
    const computed = globSync("{extensions,src}/**/*.ts", { cwd: root })
      .filter((file) => file !== join("src", "cli.ts"))
      .filter((file) => COMPUTED_IMPORT.test(readFileSync(join(root, file), "utf8")));

    expect(computed).toEqual([]);
  });

  it("tells a literal specifier from a computed one", () => {
    const calls = [
      'import( "./a.ts")',
      "import(`./b.ts`)",
      'import("./c.ts", { with: {} })',
      'import("@agntn/" + name)',
      "import(`./${name}.ts`)",
      "import(url.href)",
    ];

    expect(calls.filter((call) => call.match(COMPUTED_IMPORT))).toEqual(calls.slice(3));
  });
});
