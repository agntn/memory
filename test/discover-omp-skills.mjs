import assert from "node:assert/strict";

import { scanSkillsFromDir } from "@oh-my-pi/pi-coding-agent/discovery/helpers";

const { items, warnings } = await scanSkillsFromDir(
  {},
  {
    dir: process.argv[2],
    level: "user",
    providerId: "plugin",
    requireDescription: true,
  },
);
assert.deepEqual(warnings, []);
console.log(
  JSON.stringify(items.map((skill) => [skill.name, skill.path, skill.frontmatter.description])),
);
