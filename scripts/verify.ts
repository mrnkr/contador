import { appendFile, readdir, readFile } from 'fs/promises';
import { Ollama } from 'ollama';
import { join } from 'path';

import type { Impact } from './analyze.js';
import { parseImpact } from './analyze.js';
import type { ClassificationResult } from './classify.js';
import { readJsonSafe } from './lib/fs-helpers.js';
import { parseModelArg, resolveModel } from './lib/ollama-model.js';
import { chatWithRetry } from './lib/ollama-retry.js';

const ROOT = join(import.meta.dirname, '..');
const PROFILE_FILE = join(ROOT, 'data', 'perfil_fiscal.md');
const INTERPRETATIONS_DIR = join(ROOT, 'data', 'interpretations');
const CLASSIFIED_DIR = join(ROOT, 'data', 'classified');

const ollama = new Ollama();
const DEFAULT_MODEL = 'gpt-oss:20b';
const MODEL = parseModelArg(process.argv) ?? DEFAULT_MODEL;
const DRY_RUN = process.argv.includes('--dry-run');
const MAX_ATTEMPTS = 3;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseDateArg(argv: string[]): string | undefined {
  const idx = argv.findIndex((a) => a === '--date');
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function needsVerification(impact: Impact): boolean {
  return impact.confianza === 'media' || impact.confianza === 'baja';
}

function buildProsecutorPrompt(
  profile: string,
  docContent: string,
  impact: Impact,
): { system: string; user: string } {
  const system = `Eres un abogado tributarista uruguayo (DGI/BPS) que argumenta a FAVOR del veredicto de un analista fiscal.
Tu tarea es defender que el documento SÍ aplica al contribuyente y que la acción requerida es realmente obligatoria.
Citá texto TEXTUAL del documento como evidencia. Si no encontrás evidencia textual concreta, decilo explícitamente en vez de inventar.
Sé persuasivo pero honesto: no exageres más allá de lo que el texto sostiene.
Respondé en texto plano, sin formato Markdown (nada de **negrita**, cursiva, etc.), salvo las comillas para citar el documento.`;

  const user = `[PERFIL FISCAL]
${profile}

[DOCUMENTO]
${docContent.slice(0, 4000)}

[VEREDICTO DEL ANALISTA]
- Aplica: ${impact.aplica}
- Área: ${impact.area}
- Qué cambia: ${impact.queCambia}
- Acción requerida: ${impact.accion}
- Confianza: ${impact.confianza}

---

Argumentá a favor de este veredicto en máximo 150 palabras. Citá texto del documento entre comillas como evidencia.`;

  return { system, user };
}

function buildDefensePrompt(
  profile: string,
  docContent: string,
  impact: Impact,
): { system: string; user: string } {
  const system = `Eres un abogado tributarista uruguayo (DGI/BPS) que argumenta EN CONTRA del veredicto de un analista fiscal.
Tu tarea es cuestionar que el documento aplique al contribuyente, o que la acción requerida sea realmente obligatoria (podría ser opcional, informativa, o no aplicar).
Citá texto TEXTUAL del documento como evidencia de tu objeción, o señalá explícitamente si no hay evidencia textual que respalde el veredicto original.
Sé riguroso pero honesto: no inventes objeciones sin base en el texto.
Respondé en texto plano, sin formato Markdown (nada de **negrita**, cursiva, etc.), salvo las comillas para citar el documento.`;

  const user = `[PERFIL FISCAL]
${profile}

[DOCUMENTO]
${docContent.slice(0, 4000)}

[VEREDICTO DEL ANALISTA]
- Aplica: ${impact.aplica}
- Área: ${impact.area}
- Qué cambia: ${impact.queCambia}
- Acción requerida: ${impact.accion}
- Confianza: ${impact.confianza}

---

Argumentá en contra de este veredicto en máximo 150 palabras. Citá texto del documento entre comillas, o señalá la ausencia de evidencia.`;

  return { system, user };
}

function buildJudgePrompt(
  profile: string,
  docContent: string,
  impact: Impact,
  prosecution: string,
  defense: string,
): { system: string; user: string } {
  const system = `Eres un juez tributario uruguayo imparcial (DGI/BPS).
Recibís el veredicto original de un analista, un alegato a favor (fiscal) y uno en contra (defensa) sobre el mismo documento.
Decidí el veredicto final priorizando SIEMPRE evidencia textual concreta del documento por sobre argumentos retóricos.
Sé conservador: ante duda entre alertar o no, o entre "obligatorio" y "opcional", preferí la opción que evite generar una alerta o acción innecesaria.
Responde en español con el formato Markdown exacto indicado.
No agregues ningún formato Markdown que no esté ya en la plantilla (nada de **negrita**, cursiva, etc.): el texto de cada campo debe ser plano.`;

  const user = `[PERFIL FISCAL]
${profile}

[DOCUMENTO]
${docContent.slice(0, 4000)}

[VEREDICTO ORIGINAL DEL ANALISTA]
- Aplica: ${impact.aplica}
- Área: ${impact.area}
- Qué cambia: ${impact.queCambia}
- Desde cuándo: ${impact.desdeCuando}
- Acción requerida: ${impact.accion}
- Confianza: ${impact.confianza}

[ALEGATO A FAVOR (FISCAL)]
${prosecution}

[ALEGATO EN CONTRA (DEFENSA)]
${defense}

---

Decidí el veredicto final. Respondé con este formato exacto:

## Impacto

- ¿Aplica a mi caso?: sí/no
- Área: IVA / IRPF / BPS / N/A
- Qué cambia: (descripción breve o "N/A")
- Desde cuándo: (fecha o "N/A")
- Acción requerida: (descripción breve, SOLO si es obligatoria y su incumplimiento trae consecuencia negativa concreta —multa, pérdida de plazo, sanción, etc. Si es opcional, informativa, o "puede si quiere", responder exactamente "Ninguna", sin ninguna aclaración adicional)

## Confianza
alta / media / baja

## Resumen
(Una oración resumiendo el veredicto final y por qué, mencionando si cambió respecto al analista)`;

  return { system, user };
}

async function argue(
  system: string,
  user: string,
  label: string,
): Promise<string> {
  if (DRY_RUN) return '(dry-run) sin alegato generado.';

  return chatWithRetry(
    ollama,
    MODEL,
    system,
    user,
    (text) => text,
    () => '[ERROR DE OLLAMA] No se pudo generar el alegato.',
    { label, logPrefix: '[verify]', maxAttempts: 1 },
  );
}

async function judge(
  profile: string,
  docContent: string,
  impact: Impact,
  prosecution: string,
  defense: string,
): Promise<{ analysisText: string; impact: Impact }> {
  if (DRY_RUN) {
    return { analysisText: '(dry-run) veredicto sin cambios.', impact };
  }

  const { system, user } = buildJudgePrompt(
    profile,
    docContent,
    impact,
    prosecution,
    defense,
  );

  return chatWithRetry(
    ollama,
    MODEL,
    system,
    user,
    (text) => ({ analysisText: text, impact: parseImpact(text, impact.slug) }),
    () => ({
      analysisText:
        '[ERROR DE VERIFICACION] Se mantiene el veredicto original.',
      impact,
    }),
    { label: impact.slug, logPrefix: '[verify]', maxAttempts: MAX_ATTEMPTS },
  );
}

async function appendVerificationTranscript(
  filePath: string | undefined,
  impact: Impact,
  prosecution: string,
  defense: string,
  judgeText: string,
  changed: boolean,
): Promise<void> {
  if (!filePath) return;

  const section = `\n\n---\n\n### Verificación adversarial: ${impact.title ?? impact.slug} (${changed ? 'veredicto cambiado' : 'veredicto confirmado'})

**URL:** ${impact.url ?? 'N/A'}

**Alegato a favor (fiscal):**
${prosecution}

**Alegato en contra (defensa):**
${defense}

**Veredicto final (juez):**
${judgeText}
`;

  await appendFile(filePath, section, 'utf-8');
}

export async function verify(impacts: Impact[]): Promise<Impact[]> {
  const toVerify = impacts.filter(needsVerification);

  if (toVerify.length === 0) {
    console.log(
      '[verify] No hay veredictos de confianza media/baja para verificar',
    );
    return impacts;
  }

  if (!DRY_RUN) {
    await resolveModel(ollama, MODEL);
  }

  let profile: string;
  try {
    profile = await readFile(PROFILE_FILE, 'utf-8');
  } catch (err) {
    console.error(
      `[verify] No se puede leer perfil_fiscal.md: ${(err as Error).message}`,
    );
    return impacts;
  }

  for (const impact of toVerify) {
    console.log(`[verify] Verificando: ${impact.title?.slice(0, 60)}`);

    if (!impact.sourceFile) {
      console.warn(`[verify] Sin sourceFile para ${impact.slug}, se omite`);
      continue;
    }

    let docContent: string;
    try {
      docContent = await readFile(impact.sourceFile, 'utf-8');
    } catch (err) {
      console.warn(
        `[verify] No se puede leer ${impact.sourceFile}: ${(err as Error).message}`,
      );
      continue;
    }

    const prosecutionPrompt = buildProsecutorPrompt(
      profile,
      docContent,
      impact,
    );
    const defensePrompt = buildDefensePrompt(profile, docContent, impact);

    const [prosecution, defense] = await Promise.all([
      argue(
        prosecutionPrompt.system,
        prosecutionPrompt.user,
        `${impact.slug}:fiscal`,
      ),
      argue(defensePrompt.system, defensePrompt.user, `${impact.slug}:defensa`),
    ]);

    const { analysisText: judgeText, impact: finalImpact } = await judge(
      profile,
      docContent,
      impact,
      prosecution,
      defense,
    );

    const changed =
      finalImpact.aplica !== impact.aplica ||
      finalImpact.accion !== impact.accion ||
      finalImpact.confianza !== impact.confianza;

    if (changed) {
      console.log(
        `[verify] Veredicto CAMBIADO para ${impact.slug}: aplica ${impact.aplica}→${finalImpact.aplica}, acción "${impact.accion}"→"${finalImpact.accion}", confianza ${impact.confianza}→${finalImpact.confianza}`,
      );
    }

    finalImpact.title = impact.title;
    finalImpact.source = impact.source;
    finalImpact.date = impact.date;
    finalImpact.url = impact.url;
    finalImpact.category = impact.category;
    finalImpact.savedTo = impact.savedTo;
    finalImpact.sourceFile = impact.sourceFile;
    finalImpact.verdictChanged = changed;

    if (!DRY_RUN) {
      await appendVerificationTranscript(
        impact.savedTo,
        impact,
        prosecution,
        defense,
        judgeText,
        changed,
      );
    }

    Object.assign(impact, finalImpact);
  }

  console.log(
    `[verify] ${toVerify.length} veredicto(s) de confianza media/baja verificados`,
  );
  return impacts;
}

const ENTRY_HEADER_RE =
  /^# (.+)\n\n\*\*Fuente:\*\*.*\n\*\*Fecha:\*\*.*\n\*\*URL:\*\*.*\n\*\*Categoría:\*\*.*\n\n([\s\S]+)$/;

async function loadImpactsFromInterpretations(date: string): Promise<Impact[]> {
  const mdPath = join(INTERPRETATIONS_DIR, `${date}.md`);

  let content: string;
  try {
    content = await readFile(mdPath, 'utf-8');
  } catch {
    console.log(`[verify] No existe ${mdPath}, nada para verificar`);
    return [];
  }

  const classifiedFiles = await readdir(CLASSIFIED_DIR).catch(
    () => [] as string[],
  );
  const classifiedItems = await Promise.all(
    classifiedFiles
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJsonSafe<ClassificationResult>(join(CLASSIFIED_DIR, f))),
  );
  const bySlugTitle = new Map(
    classifiedItems.map((item) => [item.title, item]),
  );

  const chunks = content.split('\n\n---\n\n');
  const impacts: Impact[] = [];

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    if (!chunk.startsWith('# ')) continue;

    const match = ENTRY_HEADER_RE.exec(chunk);
    if (!match) continue;

    const [, title, analysisText] = match;

    const alreadyVerified = chunks[i + 1]?.startsWith(
      '### Verificación adversarial',
    );
    if (alreadyVerified) {
      console.log(`[verify] Ya verificado: ${title.slice(0, 60)}, se omite`);
      continue;
    }

    const classified = bySlugTitle.get(title);
    if (!classified) {
      console.warn(
        `[verify] No se encuentra "${title.slice(0, 60)}" en classified/, se omite`,
      );
      continue;
    }

    let impact: Impact;
    try {
      impact = parseImpact(analysisText, classified.slug);
    } catch (err) {
      console.warn(
        `[verify] No se puede parsear el análisis de "${title.slice(0, 60)}": ${(err as Error).message}`,
      );
      continue;
    }

    impact.title = classified.title;
    impact.source = classified.source;
    impact.date = classified.date;
    impact.url = classified.url;
    impact.category = classified.category;
    impact.sourceFile = classified.source_file;
    impact.savedTo = mdPath;

    impacts.push(impact);
  }

  return impacts;
}

if (import.meta.filename === process.argv[1]) {
  (async () => {
    const date = parseDateArg(process.argv) ?? today();
    const impacts = await loadImpactsFromInterpretations(date);
    await verify(impacts);
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
