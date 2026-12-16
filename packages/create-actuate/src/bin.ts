#!/usr/bin/env node
import { relative } from "node:path";
import { MIN_NODE, parseCreateArgs, scaffold, templateNames } from "./index.js";

try {
  const args = parseCreateArgs(process.argv.slice(2), process.env);
  if (args.help) {
    console.log(`Usage: npm create actuate [dir] -- [--template <name>] [--ref <git-ref>]

The -- matters: without it npm keeps --template for itself.

Templates: ${(await templateNames(args.ref)).join(", ")}
What each one does: https://github.com/actuate-run/templates`);
    process.exit(0);
  }
  for (const note of args.notes) console.warn(`! ${note}`);
  const dir = await scaffold({
    dir: args.dir ?? "my-actuator",
    ...(args.template ? { template: args.template } : {}),
    ...(args.ref ? { ref: args.ref } : {}),
  });
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  const [needMajor = 0, needMinor = 0] = MIN_NODE.split(".").map(Number);
  if (major < needMajor || (major === needMajor && minor < needMinor)) {
    console.warn(`\n! This is Node.js ${process.versions.node}. The project needs Node.js ${MIN_NODE} or later to run and test: upgrade before the steps below.`);
  }
  const cd = relative(process.cwd(), dir);
  console.log(`
Next:
${cd ? `  cd ${cd}\n` : ""}  npm install
  npx actuate dev       run it locally, with the platform's guards
  npx actuate test      run its tests
  npx actuate doctor    check Node, providers and login

Docs: https://actuate.run/docs/getting-started/quickstart/
`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}
