import { readdir, readFile } from 'fs/promises';
import { Ollama } from 'ollama';
import { basename, join } from 'path';

import {
  ensureDir,
  fileExists,
  readJsonSafe,
  writeJson,
} from './lib/fs-helpers.js';
import { parseModelArg, resolveModel } from './lib/ollama-model.js';
import { chatWithRetry } from './lib/ollama-retry.js';

const ROOT = join(import.meta.dirname, '..');
const RAW_DIR = join(ROOT, 'data', 'raw');
const CLASSIFIED_DIR = join(ROOT, 'data', 'classified');

const ollama = new Ollama();
const DEFAULT_MODEL = 'gpt-oss:20b';
const MODEL = parseModelArg(process.argv) ?? DEFAULT_MODEL;
const DRY_RUN = process.argv.includes('--dry-run');
const MAX_ATTEMPTS = 3;

export interface ClassificationResult {
  slug: string;
  source_file: string;
  title: string;
  date: string;
  source: string;
  url: string;
  category: 'IVA' | 'IRPF' | 'BPS' | 'vencimientos' | 'irrelevante';
  score: number;
  reasoning: string;
  classified_at: string;
}

interface Frontmatter {
  meta: Record<string, string>;
  body: string;
}

function extractFrontmatter(content: string): Frontmatter {
  const match = content.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) return { meta: {}, body: content };

  const meta: Record<string, string> = {};
  for (const line of match[1].split('\n')) {
    const [key, ...val] = line.split(': ');
    if (key && val.length)
      meta[key.trim()] = val.join(': ').replace(/^"|"$/g, '');
  }
  return { meta, body: match[2] };
}

function buildClassifyPrompt(
  title: string,
  excerpt: string,
): { system: string; user: string } {
  const system = `Eres un clasificador de normativa fiscal uruguaya.
Tu tarea es categorizar documentos de DGI y BPS según su relevancia para un contribuyente con este perfil:
- Unipersonal, servicios de software, cliente en USA
- IVA exento (exportación de servicios)
- IRPF exento (fuente extranjera)
- BPS tipo 80, FONASA

Categorías posibles:
- IVA: cambios en IVA, exportación de servicios, exenciones
- IRPF: cambios en IRPF, rentas de trabajo, categoría II, fuente extranjera
- BPS: cambios en BPS, FONASA, aportes, tipo de contribuyente 80
- vencimientos: fechas de vencimiento, calendarios, plazos, fechas límite de pago o declaración
- irrelevante: no afecta al perfil descrito

Responde ÚNICAMENTE con JSON válido. Sin texto adicional.
Formato requerido:
{"category": "IVA|IRPF|BPS|vencimientos|irrelevante", "score": 0.0-1.0, "reasoning": "una oración"}

El score debe reflejar qué tan probable es que impacte directamente al contribuyente descrito.
Palabras clave de alta relevancia: exportación de servicios, IRPF categoría II, fuente extranjera, FONASA, BPS tipo 80, unipersonal, servicios al exterior, vencimiento, calendario, plazo, fecha límite.`;

  const user = `Título: ${title}

Contenido (extracto):
${excerpt}`;

  return { system, user };
}

const VALID_CATEGORIES: readonly string[] = [
  'IVA',
  'IRPF',
  'BPS',
  'vencimientos',
  'irrelevante',
];

function parseClassifyResponse(
  text: string,
): Pick<ClassificationResult, 'category' | 'score' | 'reasoning'> {
  const parsed = JSON.parse(text.trim()) as {
    category: string;
    score: number;
    reasoning: string;
  };
  if (!VALID_CATEGORIES.includes(parsed.category)) {
    throw new Error(
      `Categoría inválida: "${parsed.category}". Debe ser exactamente una de: ${VALID_CATEGORIES.join(', ')} (un solo valor, sin combinar con "|").`,
    );
  }
  return {
    category: parsed.category as ClassificationResult['category'],
    score: Number(parsed.score) || 0,
    reasoning: parsed.reasoning || '',
  };
}

function buildFallbackClassification(
  reason: 'api_error' | 'parse_error',
): Pick<ClassificationResult, 'category' | 'score' | 'reasoning'> {
  return { category: 'irrelevante', score: 0, reasoning: reason };
}

export async function classify(
  rawFilePaths: string[],
): Promise<ClassificationResult[]> {
  await ensureDir(CLASSIFIED_DIR);

  if (!rawFilePaths || rawFilePaths.length === 0) {
    const files = await readdir(RAW_DIR).catch(() => [] as string[]);
    rawFilePaths = files
      .filter((f) => f.endsWith('.md'))
      .map((f) => join(RAW_DIR, f));
  }

  if (!DRY_RUN && rawFilePaths.length > 0) {
    await resolveModel(ollama, MODEL);
  }

  const results: ClassificationResult[] = [];

  for (const filePath of rawFilePaths) {
    const filename = basename(filePath, '.md');
    const classifiedPath = join(CLASSIFIED_DIR, `${filename}.json`);

    if (fileExists(classifiedPath)) {
      console.log(`[classify] Ya clasificado: ${filename}`);
      const existing = await readJsonSafe<ClassificationResult>(classifiedPath);
      results.push(existing);
      continue;
    }

    let content: string;
    try {
      content = await readFile(filePath, 'utf-8');
    } catch (err) {
      console.warn(
        `[classify] No se puede leer ${filePath}: ${(err as Error).message}`,
      );
      continue;
    }

    const { meta, body } = extractFrontmatter(content);
    const title = meta['title'] || filename;
    const excerpt = body.slice(0, 600).trim();

    console.log(`[classify] Clasificando: ${title.slice(0, 60)}`);

    const { system, user } = buildClassifyPrompt(title, excerpt);
    const classification = DRY_RUN
      ? { category: 'irrelevante' as const, score: 0, reasoning: 'dry-run' }
      : await chatWithRetry(
          ollama,
          MODEL,
          system,
          user,
          parseClassifyResponse,
          buildFallbackClassification,
          {
            label: filename,
            logPrefix: '[classify]',
            maxAttempts: MAX_ATTEMPTS,
          },
        );

    const result: ClassificationResult = {
      slug: filename,
      source_file: filePath,
      title,
      date: meta['date'] ?? '',
      source: meta['source'] ?? '',
      url: meta['url'] ?? '',
      ...classification,
      classified_at: new Date().toISOString(),
    };

    await writeJson(classifiedPath, result);
    results.push(result);

    await new Promise((r) => setTimeout(r, 1000));
  }

  console.log(`[classify] ${results.length} documentos clasificados`);
  return results;
}

if (import.meta.filename === process.argv[1]) {
  classify([]).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
