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

describe("the source OMP loads", () => {
  /** Compiled OMP resolves bare imports only below a literal specifier; `cli.ts` runs under Node alone. */
  it("imports every module by a literal specifier", () => {
    const computed = globSync("{extensions,src}/**/*.ts", { cwd: root })
      .filter((file) => file !== join("src", "cli.ts"))
      .flatMap((file) =>
        [...readFileSync(join(root, file), "utf8").matchAll(/\bimport\(\s*(?!["'])/gu)].map(
          () => file,
        ),
      );

    expect(computed).toEqual([]);
  });
});
