import assert from "node:assert/strict";

import { loadCapability } from "@oh-my-pi/pi-coding-agent/capability";
import { skillCapability } from "@oh-my-pi/pi-coding-agent/capability/skill";
import "@oh-my-pi/pi-coding-agent/discovery/omp-plugins";

const [, , packageRoot, entrypoint] = process.argv;

/** @import { Skill } from "@oh-my-pi/pi-coding-agent/capability/skill" */
/** @import { LoadOptions } from "@oh-my-pi/pi-coding-agent/capability" */

async function discover(root) {
  /** @type {LoadOptions<Skill>} */
  const options = {
    cwd: packageRoot,
    providers: ["omp-plugins"],
    extensionRoots: {
      mode: "explicit-only",
      explicit: [root],
      configured: [],
      configuredLevel: "user",
    },
  };
  const { items, warnings } = await loadCapability(skillCapability.id, options);
  assert.deepEqual(warnings, []);
  return items;
}

const items = await discover(packageRoot);
assert.deepEqual(await discover(entrypoint), [], "A file alone cannot supply sibling skills");
console.log(
  JSON.stringify(items.map((skill) => [skill.name, skill.path, skill.frontmatter?.description])),
);
