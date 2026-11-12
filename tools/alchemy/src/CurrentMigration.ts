/** Read the platform's fixed graphile-migrate layout without executing app configuration. */
import { Effect, FileSystem } from "effect";
import { OpsError } from "./Exec.ts";

/** Relative current migration files that contain SQL, excluding whitespace and SQL comments. */
export const pending = Effect.fn("CurrentMigration.pending")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(directory);
  const currentDirectory = "migrations/current";
  const files = ["migrations/current.sql"];
  if (yield* fs.exists(`${root}/${currentDirectory}`)) {
    const resolved = yield* fs.realPath(`${root}/${currentDirectory}`);
    if (!resolved.startsWith(`${root}/`)) {
      return yield* new OpsError({ message: `${currentDirectory} must stay inside the app tree` });
    }
    files.push(
      ...(yield* fs.readDirectory(resolved))
        .filter((name) => name.endsWith(".sql"))
        .sort()
        .map((name) => `${currentDirectory}/${name}`),
    );
  }
  return yield* Effect.filter(files, (file) =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(`${root}/${file}`))) return false;
      const resolved = yield* fs.realPath(`${root}/${file}`);
      if (!resolved.startsWith(`${root}/`)) {
        return yield* new OpsError({ message: `${file} must stay inside the app tree` });
      }
      return containsSql(yield* fs.readFileString(resolved));
    }),
  );
});

/** Refuse production before a build, even when the tree already has a test signoff. */
export const requireCommitted = Effect.fn("CurrentMigration.requireCommitted")(function* (
  directory: string,
) {
  const files = yield* pending(directory);
  if (files.length > 0) {
    return yield* new OpsError({
      message: `Current migration contains SQL:\n${files.map((file) => `  ${file}`).join("\n")}\nRun \`ops promote\` before releasing main.`,
    });
  }
});

/** PostgreSQL permits nested block comments. Stop at the first non-comment token. */
const containsSql = (text: string): boolean => {
  let offset = 0;
  let depth = 0;
  while (offset < text.length) {
    const pair = text.slice(offset, offset + 2);
    if (pair === "/*") {
      depth += 1;
      offset += 2;
      continue;
    }
    if (depth > 0 && pair === "*/") {
      depth -= 1;
      offset += 2;
      continue;
    }
    if (depth > 0 || /\s/.test(text[offset])) {
      offset += 1;
      continue;
    }
    if (pair === "--") {
      offset += text.slice(offset).search(/[\r\n]|$/);
      continue;
    }
    return true;
  }
  // An unterminated comment is invalid SQL and must be corrected before release.
  return depth > 0;
};
