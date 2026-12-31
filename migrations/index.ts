import { readMigrations } from "@agntn/databases";

const files = await readMigrations({ directory: import.meta.dirname });
if (files.length === 0) throw new Error("Missing profile registry migrations");

/** A Worker has no checkout. Ship the SQL and its checksum, not the build machine's paths. */
export const registryMigrations = files.map(({ name, sql, checksum }) => {
  const statement = sql.trim().replace(/;$/u, "");
  if (!statement || statement.includes(";")) {
    throw new Error(`${name}: use one D1 statement per migration`);
  }
  return { name, sql, checksum };
});
