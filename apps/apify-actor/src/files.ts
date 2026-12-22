import { glob } from "glob";

const SOURCE_GLOBS = [
  "**/*.{tsx,jsx,ts,js,vue,svelte,css,scss,sass,less,html,astro}",
];

const IGNORE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/build/**",
  "**/.git/**",
  "**/.next/**",
  "**/coverage/**",
  "**/vendor/**",
];

export async function listScannableFiles(
  projectRoot: string,
): Promise<string[]> {
  const files = await glob(SOURCE_GLOBS, {
    cwd: projectRoot,
    ignore: IGNORE,
    nodir: true,
    dot: false,
  });
  return files.sort();
}

export async function assertWithinMaxFiles(
  projectRoot: string,
  maxFiles: number,
): Promise<number> {
  const files = await listScannableFiles(projectRoot);
  if (files.length > maxFiles) {
    throw new Error(
      `Repository has ${files.length} scannable files, which exceeds maxFiles=${maxFiles}. Raise maxFiles or set subpath to a smaller directory.`,
    );
  }
  return files.length;
}
