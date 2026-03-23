import { existsSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';

export async function ensureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true });
}

export async function readJsonSafe<T = Record<string, unknown>>(
  filePath: string,
  fallback: T = {} as T,
): Promise<T> {
  try {
    const text = await readFile(filePath, 'utf-8');
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

export async function writeJson(
  filePath: string,
  data: unknown,
): Promise<void> {
  await writeFile(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

export function fileExists(filePath: string): boolean {
  return existsSync(filePath);
}
