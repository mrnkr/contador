import { readdir, unlink } from 'fs/promises';
import { join } from 'path';

import type { ClassificationResult } from './classify.js';
import { fileExists, readJsonSafe } from './lib/fs-helpers.js';

const ROOT = join(import.meta.dirname, '..');
const RAW_DIR = join(ROOT, 'data', 'raw');
const CLASSIFIED_DIR = join(ROOT, 'data', 'classified');

export async function cleanup(): Promise<{ deleted: string[] }> {
  const files = await readdir(CLASSIFIED_DIR).catch(() => [] as string[]);
  const deleted: string[] = [];

  for (const file of files) {
    if (!file.endsWith('.json')) continue;

    const classifiedPath = join(CLASSIFIED_DIR, file);
    const result = await readJsonSafe<ClassificationResult>(classifiedPath);
    if (result.category !== 'irrelevante') continue;

    const rawPath =
      result.source_file ||
      join(RAW_DIR, `${file.slice(0, -'.json'.length)}.md`);

    if (fileExists(rawPath)) {
      await unlink(rawPath);
      deleted.push(rawPath);
    }

    await unlink(classifiedPath);
    deleted.push(classifiedPath);

    console.log(`[cleanup] Eliminado: ${file.slice(0, -'.json'.length)}`);
  }

  console.log(`[cleanup] ${deleted.length} archivo(s) eliminado(s)`);
  return { deleted };
}

if (import.meta.filename === process.argv[1]) {
  cleanup().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
