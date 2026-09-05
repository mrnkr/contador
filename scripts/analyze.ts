import { appendFile, readdir, readFile } from 'fs/promises';
import { Ollama } from 'ollama';
import { join } from 'path';

import type { ClassificationResult } from './classify.js';
import { ensureDir, fileExists, readJsonSafe } from './lib/fs-helpers.js';

const ROOT = join(import.meta.dirname, '..');
const PROFILE_FILE = join(ROOT, 'data', 'perfil_fiscal.md');
const INTERPRETATIONS_DIR = join(ROOT, 'data', 'interpretations');
const CLASSIFIED_DIR = join(ROOT, 'data', 'classified');

const ollama = new Ollama();
const MODEL = 'gpt-oss:20b';
const DRY_RUN = process.argv.includes('--dry-run');

export interface Impact {
  slug: string;
  aplica: string;
  area: string;
  queCambia: string;
  desdeCuando: string;
  accion: string;
  confianza: string;
  resumen: string;
  title?: string;
  source?: string;
  date?: string;
  url?: string;
  category?: string;
  savedTo?: string;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function buildAnalyzePrompt(
  profile: string,
  docContent: string,
): { system: string; user: string } {
  const system = `Eres un experto en derecho tributario uruguayo (DGI y BPS).
Analizas documentos fiscales para evaluar su impacto sobre un contribuyente específico.
Debes ser preciso y conservador: solo indica que aplica si hay evidencia clara en el documento.
Responde en español con el formato Markdown exacto indicado.`;

  const user = `[PERFIL FISCAL]
${profile}

[DOCUMENTO]
${docContent.slice(0, 4000)}

---

Analiza si este documento afecta al contribuyente del perfil fiscal. Responde con este formato exacto:

## Impacto

- ¿Aplica a mi caso?: sí/no
- Área: IVA / IRPF / BPS / N/A
- Qué cambia: (descripción breve o "N/A")
- Desde cuándo: (fecha o "N/A")
- Acción requerida: (qué debe hacer el contribuyente o "Ninguna")

## Confianza
alta / media / baja

## Resumen
(Una oración resumiendo el documento y su relevancia para este perfil)`;

  return { system, user };
}

function parseImpact(text: string, slug: string): Impact {
  const aplica =
    /¿Aplica a mi caso\?:\s*(sí|no)/i.exec(text)?.[1]?.toLowerCase() ?? 'no';
  const area = /Área:\s*(.+)/i.exec(text)?.[1]?.trim() ?? 'N/A';
  const queCambia = /Qué cambia:\s*(.+)/i.exec(text)?.[1]?.trim() ?? 'N/A';
  const desdeCuando = /Desde cuándo:\s*(.+)/i.exec(text)?.[1]?.trim() ?? 'N/A';
  const accion =
    /Acción requerida:\s*(.+)/i.exec(text)?.[1]?.trim() ?? 'Ninguna';
  const confianza =
    /## Confianza\s*\n\s*(alta|media|baja)/i.exec(text)?.[1]?.toLowerCase() ??
    'baja';
  const resumen = /## Resumen\s*\n\s*(.+)/i.exec(text)?.[1]?.trim() ?? '';

  return {
    slug,
    aplica,
    area,
    queCambia,
    desdeCuando,
    accion,
    confianza,
    resumen,
  };
}

async function appendToInterpretations(
  date: string,
  slug: string,
  analysisText: string,
  meta: Partial<ClassificationResult>,
): Promise<string> {
  const filePath = join(INTERPRETATIONS_DIR, `${date}.md`);
  const separator = fileExists(filePath) ? '\n\n---\n\n' : '';

  const header = `# ${meta.title ?? slug}\n\n**Fuente:** ${meta.source ?? 'N/A'}  \n**Fecha:** ${meta.date ?? date}  \n**URL:** ${meta.url ?? 'N/A'}  \n**Categoría:** ${meta.category ?? 'N/A'} (score: ${meta.score ?? 'N/A'})\n\n`;

  await appendFile(filePath, `${separator}${header}${analysisText}\n`, 'utf-8');
  return filePath;
}

export async function analyze(
  classifiedItems: ClassificationResult[],
): Promise<Impact[]> {
  await ensureDir(INTERPRETATIONS_DIR);

  const relevant = classifiedItems.filter(
    (item) => item.category !== 'irrelevante' && item.score >= 0.4,
  );

  if (relevant.length === 0) {
    console.log('[analyze] No hay documentos relevantes para analizar');
    return [];
  }

  let profile: string;
  try {
    profile = await readFile(PROFILE_FILE, 'utf-8');
  } catch (err) {
    console.error(
      `[analyze] No se puede leer perfil_fiscal.md: ${(err as Error).message}`,
    );
    return [];
  }

  const date = today();
  const impacts: Impact[] = [];

  for (const item of relevant) {
    console.log(`[analyze] Analizando: ${item.title?.slice(0, 60)}`);

    let docContent: string;
    try {
      docContent = await readFile(item.source_file, 'utf-8');
    } catch (err) {
      console.warn(
        `[analyze] No se puede leer ${item.source_file}: ${(err as Error).message}`,
      );
      continue;
    }

    let analysisText: string;
    if (DRY_RUN) {
      analysisText = `## Impacto\n\n- ¿Aplica a mi caso?: no\n- Área: N/A\n- Qué cambia: N/A\n- Desde cuándo: N/A\n- Acción requerida: Ninguna\n\n## Confianza\nbaja\n\n## Resumen\n(dry-run)`;
    } else {
      const { system, user } = buildAnalyzePrompt(profile, docContent);
      try {
        const res = await ollama.chat({
          model: MODEL,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        });
        analysisText = res.message.content;
      } catch (err) {
        console.warn(
          `[analyze] Error de Ollama para ${item.slug}: ${(err as Error).message}`,
        );
        analysisText = `[ERROR DE OLLAMA: ${(err as Error).message}]\n\nDocumento no pudo ser analizado.`;
      }
    }

    const impact = parseImpact(analysisText, item.slug);
    impact.title = item.title;
    impact.source = item.source;
    impact.date = item.date;
    impact.url = item.url;
    impact.category = item.category;

    const savedTo = await appendToInterpretations(
      date,
      item.slug,
      analysisText,
      item,
    );
    impact.savedTo = savedTo;

    impacts.push(impact);

    await new Promise((r) => setTimeout(r, 1000));
  }

  console.log(`[analyze] ${impacts.length} documentos analizados`);
  return impacts;
}

if (import.meta.filename === process.argv[1]) {
  (async () => {
    const files = await readdir(CLASSIFIED_DIR).catch(() => [] as string[]);
    const items = await Promise.all(
      files
        .filter((f) => f.endsWith('.json'))
        .map((f) =>
          readJsonSafe<ClassificationResult>(join(CLASSIFIED_DIR, f)),
        ),
    );
    await analyze(items);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
