import { createInterface } from 'node:readline/promises';
import type { Ollama } from 'ollama';

export function parseModelArg(argv: string[]): string | undefined {
  const idx = argv.findIndex((a) => a === '-m' || a === '--model');
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

function normalizeModelName(name: string): string {
  return name.includes(':') ? name : `${name}:latest`;
}

async function modelExists(ollama: Ollama, model: string): Promise<boolean> {
  const { models } = await ollama.list();
  const target = normalizeModelName(model);
  return models.some(
    (m) =>
      normalizeModelName(m.name) === target ||
      normalizeModelName(m.model) === target,
  );
}

async function promptYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(question);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

async function pullModel(ollama: Ollama, model: string): Promise<void> {
  console.log(`[ollama] Descargando modelo "${model}"...`);
  const stream = await ollama.pull({ model, stream: true });
  for await (const part of stream) {
    if (part.total && part.completed) {
      const pct = ((part.completed / part.total) * 100).toFixed(0);
      process.stdout.write(`\r[ollama] ${part.status} ${pct}%`);
    } else if (part.status) {
      process.stdout.write(`\r[ollama] ${part.status}`);
    }
  }
  process.stdout.write('\n');
  console.log(`[ollama] Modelo "${model}" listo.`);
}

export async function resolveModel(
  ollama: Ollama,
  model: string,
): Promise<string> {
  if (await modelExists(ollama, model)) return model;

  const wantsPull = await promptYesNo(
    `[ollama] Modelo "${model}" no encontrado localmente. ¿Descargarlo ahora? (y/n): `,
  );

  if (!wantsPull) {
    console.error(`[ollama] Modelo "${model}" no disponible. Abortando.`);
    process.exit(1);
  }

  await pullModel(ollama, model);
  return model;
}
