import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const temporaryDirectory = await mkdtemp(`${root}.package-smoke-`);

try {
  await exec("npm", ["pack", "--pack-destination", temporaryDirectory], {
    cwd: root,
  });
  const tarball = (await readdir(temporaryDirectory)).find((file) =>
    file.endsWith(".tgz"),
  );
  if (!tarball) throw new Error("npm pack did not produce a tarball");

  const consumer = `${temporaryDirectory}/consumer`;
  await mkdir(consumer);
  await writeFile(
    `${consumer}/package.json`,
    JSON.stringify({
      name: "package-smoke-consumer",
      private: true,
      type: "module",
    }),
  );
  await exec(
    "npm",
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--package-lock=false",
      `${temporaryDirectory}/${tarball}`,
    ],
    { cwd: consumer },
  );
  await writeFile(
    `${consumer}/index.mjs`,
    `import { formatMemories, withHindsightMemory, createHindsightMemory, createHindsightClients } from "hindsight-auto-memory";\n` +
      `if ([formatMemories, withHindsightMemory, createHindsightMemory, createHindsightClients].some((value) => typeof value !== "function")) {\n` +
      `  throw new Error("Published package exports are incomplete");\n` +
      `}\n` +
      `console.log("Published package imports successfully");\n`,
  );
  const { stdout } = await exec("node", ["index.mjs"], { cwd: consumer });
  process.stdout.write(stdout);
} finally {
  await rm(temporaryDirectory, { recursive: true, force: true });
}
