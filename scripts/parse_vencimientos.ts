import { join } from 'path';

import { readJsonSafe } from './lib/fs-helpers.js';
import type { BPSCalendar, DGICalendar } from './scrape_calendario.js';

const ROOT = join(import.meta.dirname, '..');
const CALENDAR_DIR = join(ROOT, 'data', 'calendario');

export interface NextDueDates {
  bps_fonasa: string | null;
  dgi_declaration_from: string | null;
  dgi_declaration_until: string | null;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function nextDateOnOrAfter(
  dueDates: { month: string; date: string }[],
  from: string,
): string | null {
  const sorted = dueDates
    .map((v) => v.date)
    .filter(Boolean)
    .sort();

  return sorted.find((d) => d >= from) ?? sorted[sorted.length - 1] ?? null;
}

export async function getNextDueDates(): Promise<NextDueDates> {
  const bps = await readJsonSafe<BPSCalendar>(
    join(CALENDAR_DIR, 'bps_vencimientos.json'),
  );
  const dgi = await readJsonSafe<DGICalendar>(
    join(CALENDAR_DIR, 'dgi_vencimientos.json'),
  );

  const fromDate = today();
  const bpsDueDates = bps.dueDates ?? [];

  return {
    bps_fonasa: nextDateOnOrAfter(bpsDueDates, fromDate),
    dgi_declaration_from: dgi.from ?? null,
    dgi_declaration_until: dgi.until ?? null,
  };
}

export function isDueSoon(dateStr: string | null, daysAhead = 3): boolean {
  if (!dateStr) return false;
  const due = new Date(dateStr);
  const now = new Date();
  const diffMs = due.getTime() - now.getTime();
  const diffDays = diffMs / (1000 * 60 * 60 * 24);
  return diffDays <= daysAhead;
}

if (import.meta.filename === process.argv[1]) {
  getNextDueDates()
    .then((dates) => {
      console.log('Próximos vencimientos:');
      console.log(
        `  BPS FONASA:              ${dates.bps_fonasa ?? 'sin datos'}`,
      );
      console.log(
        `  DGI Declaración (desde): ${dates.dgi_declaration_from ?? 'sin datos'}`,
      );
      console.log(
        `  DGI Declaración (hasta): ${dates.dgi_declaration_until ?? 'sin datos'}`,
      );
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
