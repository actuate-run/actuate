/**
 * How the CLI's own hints and help examples spell the command. @actuate/cli is a dependency of the project, so a bare
 * `actuate` is not on PATH in a new one; `npx actuate` runs the project's copy (and a global install, if that is all
 * there is). Before a project exists there is nothing for `npx actuate` to find, and npm has an unrelated package of
 * that name, so the commands that create one name the package instead.
 */
export const CLI = "npx actuate";
export const CLI_WITHOUT_PROJECT = "npx @actuate/cli";

/** An example written as `actuate ...` (optionally after `NAME=value`), as it should be typed. */
export function runnable(example: string): string {
  return example.replace(/^((?:[A-Z_][A-Z0-9_]*=\S+ )*)actuate /, `$1${CLI} `);
}
