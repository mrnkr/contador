import axios from 'axios';
import * as cheerio from 'cheerio';
import { join } from 'path';
import { PDFParse } from 'pdf-parse';

import { ensureDir, writeJson } from './lib/fs-helpers.js';

const ROOT = join(import.meta.dirname, '..');
const CALENDAR_DIR = join(ROOT, 'data', 'calendario');
const CALENDAR_PAGE =
  'https://www.bps.gub.uy/9541/vencimientos-de-empresas.html';
const BASE_URL = 'https://www.gub.uy';

const http = axios.create({
  timeout: 30000,
  headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ContadorBot/1.0)' },
});

export interface DueDate {
  month: string;
  date: string;
}

export interface BPSCalendar {
  type: 'bps';
  category: 'fonasa';
  criterion: 'servicios_personales';
  /** Monthly payment deadlines — rightmost column (Pagos por Internet, todos los dígitos) */
  dueDates: DueDate[];
  scraped_at: string;
}

export interface DGICalendar {
  type: 'dgi_declaracion_anual';
  category: 'servicios_personales';
  from: string | null;
  until: string | null;
  scraped_at: string;
}

/** Fetches the BPS calendar page, finds the newest "Calendario de vencimientos YYYY" PDF link, and returns its parsed text. */
async function fetchNewestCalendarPdf(): Promise<string> {
  const res = await http.get<string>(CALENDAR_PAGE);
  const $ = cheerio.load(res.data);

  // Collect all links whose text matches "Calendario de vencimientos YYYY"
  const candidates: { year: number; url: string }[] = [];

  $('a').each((_, el) => {
    const text = $(el).text().trim();
    const match = text.match(/Calendario\s+de\s+vencimientos\s+(\d{4})/i);
    if (!match) return;

    const year = parseInt(match[1], 10);
    const href = $(el).attr('href');
    if (!href) return;

    const url = href.startsWith('http') ? href : `${BASE_URL}${href}`;
    candidates.push({ year, url });
  });

  if (candidates.length === 0) {
    throw new Error(
      'No se encontró ningún enlace "Calendario de vencimientos YYYY" en la página',
    );
  }

  // Pick the newest year
  candidates.sort((a, b) => b.year - a.year);
  const { year, url } = candidates[0];
  console.log(`[scrape_calendar] Downloading calendar ${year}: ${url}`);

  const pdfRes = await http.get<Buffer>(url, { responseType: 'arraybuffer' });
  const parser = new PDFParse({ data: pdfRes.data as unknown as Uint8Array });
  const result = await parser.getText();
  return result.text;
}

function extractNums(line: string): number[] {
  return (line.match(/\d+/g) ?? []).map(Number);
}

/**
 * The BPS calendar PDF has this structure when extracted as text:
 *
 *   Row "Construcción N N ...": January sub-row for Obras Públicas (Construcción)
 *   Row "Otros N N ...":        January sub-row for all other contributor types
 *   11 pure-number rows:        February through December
 *
 * The LAST number in each row is the "Pagos por Internet" column (rightmost),
 * which is the applicable deadline for Servicios Personales contributors.
 *
 * The annual Fonasa declaration deadline appears as a standalone sentence
 * at the bottom of the page.
 */
function parseBPSFromPdfText(text: string): BPSCalendar {
  const yearMatch = text.match(/Enero\s*[–-]\s*diciembre\s+(\d{4})/i);
  const year = yearMatch
    ? parseInt(yearMatch[1], 10)
    : new Date().getFullYear();

  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // January comes from the "Otros" sub-row (covers all non-construction types)
  const otrosLine = lines.find((l) => /^Otros\s+\d/i.test(l));
  // February–December: pure number rows with at least 10 numbers
  const pureNumLines = lines.filter(
    (l) => /^\d+(\s+\d+)+$/.test(l) && extractNums(l).length >= 10,
  );

  const monthEntries: { month: number; day: number }[] = [];

  if (otrosLine) {
    const nums = extractNums(otrosLine);
    monthEntries.push({ month: 1, day: nums[nums.length - 1] });
  }

  for (let i = 0; i < Math.min(pureNumLines.length, 11); i++) {
    const nums = extractNums(pureNumLines[i]);
    monthEntries.push({ month: i + 2, day: nums[nums.length - 1] });
  }

  const dueDates: DueDate[] = monthEntries.map(({ month, day }) => {
    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return { month: `${year}-${mm}`, date: `${year}-${mm}-${dd}` };
  });

  return {
    type: 'bps',
    category: 'fonasa',
    criterion: 'servicios_personales',
    dueDates,
    scraped_at: new Date().toISOString(),
  };
}

const SPANISH_MONTHS: Record<string, number> = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  setiembre: 9,
  septiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
};

/** Parses a Spanish date range like "29 de junio al 31 de agosto" given a year. */
function parseSpanishDateRange(
  text: string,
  year: number,
): { from: string; until: string } | null {
  const m = text
    .trim()
    .match(
      /(\d{1,2})\s+de\s+([a-záéíóúñ]+)\s+al\s+(\d{1,2})\s+de\s+([a-záéíóúñ]+)/i,
    );
  if (!m) return null;
  const month1 = SPANISH_MONTHS[m[2].toLowerCase()];
  const month2 = SPANISH_MONTHS[m[4].toLowerCase()];
  if (!month1 || !month2) return null;
  const dd1 = String(parseInt(m[1], 10)).padStart(2, '0');
  const mm1 = String(month1).padStart(2, '0');
  const dd2 = String(parseInt(m[3], 10)).padStart(2, '0');
  const mm2 = String(month2).padStart(2, '0');
  return { from: `${year}-${mm1}-${dd1}`, until: `${year}-${mm2}-${dd2}` };
}

async function scrapeDGI(): Promise<DGICalendar> {
  const year = new Date().getFullYear();
  const url = `https://www.gub.uy/direccion-general-impositiva/comunicacion/publicaciones/vencimientos-${year}-calendario-general-actualizado`;

  let from: string | null = null;
  let until: string | null = null;

  try {
    const res = await http.get<string>(url);
    const $ = cheerio.load(res.data);

    // Section 16 has two tables: one for IASS, one for IRPF.
    // We want the IRPF table — identified by the header "Contribuyentes de IRPF".
    $('table').each((_, tableEl) => {
      if (from) return false; // already found

      const tableText = $(tableEl).text();
      if (!tableText.includes('Contribuyentes de IRPF')) return;

      $(tableEl)
        .find('td')
        .each((__, td) => {
          const cell = $(td).text().trim();
          const range = parseSpanishDateRange(cell, year);
          if (range) {
            from = range.from;
            until = range.until;
            return false;
          }
        });
    });
  } catch (err) {
    console.warn(
      `[scrape_calendar] Error fetching DGI: ${(err as Error).message}`,
    );
  }

  return {
    type: 'dgi_declaracion_anual',
    category: 'servicios_personales',
    from,
    until,
    scraped_at: new Date().toISOString(),
  };
}

export async function scrapeCalendar(): Promise<{
  bps: BPSCalendar;
  dgi: DGICalendar;
}> {
  await ensureDir(CALENDAR_DIR);

  let pdfText: string;
  try {
    pdfText = await fetchNewestCalendarPdf();
  } catch (err) {
    console.warn(
      `[scrape_calendar] No se pudo obtener el PDF: ${(err as Error).message}`,
    );
    pdfText = '';
  }

  console.log('[scrape_calendar] Extracting BPS due dates...');
  const bps = parseBPSFromPdfText(pdfText);
  console.log(`[scrape_calendar] BPS: ${bps.dueDates.length} dates found`);

  console.log('[scrape_calendar] Fetching DGI calendar...');
  const dgi = await scrapeDGI();
  console.log(
    `[scrape_calendar] DGI: from ${dgi.from ?? 'no data'} until ${dgi.until ?? 'no data'}`,
  );

  await writeJson(join(CALENDAR_DIR, 'bps_vencimientos.json'), bps);
  await writeJson(join(CALENDAR_DIR, 'dgi_vencimientos.json'), dgi);

  return { bps, dgi };
}

if (import.meta.filename === process.argv[1]) {
  scrapeCalendar().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
