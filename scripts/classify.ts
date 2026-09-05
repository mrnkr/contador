import { readdir, readFile } from 'fs/promises';
import { Ollama } from 'ollama';
import { basename, join } from 'path';

import {
  ensureDir,
  fileExists,
  readJsonSafe,
  writeJson,
} from './lib/fs-helpers.js';

const ROOT = join(import.meta.dirname, '..');
const RAW_DIR = join(ROOT, 'data', 'raw');
const CLASSIFIED_DIR = join(ROOT, 'data', 'classified');

const ollama = new Ollama();
const MODEL = 'gpt-oss:20b';
const DRY_RUN = process.argv.includes('--dry-run');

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

async function callOllama(system: string, user: string): Promise<string> {
  if (DRY_RUN) {
    return JSON.stringify({
      category: 'irrelevante',
      score: 0,
      reasoning: 'dry-run',
    });
  }

  const res = await ollama.chat({
    model: MODEL,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  });

  return res.message.content;
}

function parseClassifyResponse(
  text: string,
  slug: string,
): Pick<ClassificationResult, 'category' | 'score' | 'reasoning'> {
  try {
    const parsed = JSON.parse(text.trim()) as {
      category: string;
      score: number;
      reasoning: string;
    };
    if (
      !['IVA', 'IRPF', 'BPS', 'vencimientos', 'irrelevante'].includes(
        parsed.category,
      )
    ) {
      throw new Error(`Categoría inválida: ${parsed.category}`);
    }
    return {
      category: parsed.category as ClassificationResult['category'],
      score: Number(parsed.score) || 0,
      reasoning: parsed.reasoning || '',
    };
  } catch (err) {
    console.warn(
      `[classify] Error parseando respuesta para ${slug}: ${(err as Error).message}`,
    );
    console.warn('[classify] Respuesta raw:', text);
    return { category: 'irrelevante', score: 0, reasoning: 'parse_error' };
  }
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
    let responseText: string;
    try {
      responseText = await callOllama(system, user);
    } catch (err) {
      console.warn(
        `[classify] Error llamando a Ollama para ${filename}: ${(err as Error).message}`,
      );
      responseText =
        '{"category":"irrelevante","score":0,"reasoning":"api_error"}';
    }

    const classification = parseClassifyResponse(responseText, filename);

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
