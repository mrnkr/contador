import axios from 'axios';
import * as cheerio from 'cheerio';
import { createHash } from 'crypto';
import { writeFile } from 'fs/promises';
import { join } from 'path';
import TurndownService from 'turndown';

import { ensureDir, readJsonSafe, writeJson } from './lib/fs-helpers.js';
import { slugify } from './lib/slugify.js';

const ROOT = join(import.meta.dirname, '..');
const RAW_DIR = join(ROOT, 'data', 'raw');
const HASHES_FILE = join(ROOT, 'data', 'hashes.json');

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
});

const http = axios.create({
  timeout: 15000,
  headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ContadorBot/1.0)' },
});

interface Article {
  title: string;
  url: string;
  date: string;
  source: 'DGI' | 'BPS';
}

interface HashEntry {
  hash: string;
  slug: string;
  rawFile: string;
  source: string;
  firstSeen: string;
}

type Hashes = Record<string, HashEntry>;

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function parseDateUY(text?: string): string {
  const m = text?.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return today();
  const [, d, mo, y] = m;
  return `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

async function fetchHtml(url: string): Promise<string> {
  const res = await http.get<string>(url);
  return res.data;
}

async function fetchArticleBody(url: string, source: string): Promise<string> {
  try {
    const html = await fetchHtml(url);
    const $ = cheerio.load(html);

    $(
      'nav, header, footer, script, style, .menu, .breadcrumb, #sidebar',
    ).remove();

    const selectors =
      source === 'DGI'
        ? [
            '.field--name-body',
            '.field--type-text-with-summary',
            'article .clearfix',
            '.view-content',
            'main',
          ]
        : [
            '.field-items .field-item',
            '.contenido',
            '#content article',
            'main',
            'article',
          ];

    for (const sel of selectors) {
      const el = $(sel).first();
      if (el.length && el.text().trim().length > 100) {
        return turndown.turndown(el.html() ?? '');
      }
    }

    return turndown.turndown($('body').html() ?? '');
  } catch (err) {
    console.warn(
      `[scrape] Error fetching article ${url}: ${(err as Error).message}`,
    );
    return '';
  }
}

async function fetchDGI(hashes: Hashes, maxPages = 3): Promise<Article[]> {
  const base = 'https://www.gub.uy';
  const articles: Article[] = [];

  for (let page = 0; page < maxPages; page++) {
    const url = `${base}/dgi/comunicacion/noticias${page > 0 ? `?page=${page}` : ''}`;
    let html: string;
    try {
      html = await fetchHtml(url);
    } catch (err) {
      console.warn(
        `[DGI] Error fetching listing page ${page}: ${(err as Error).message}`,
      );
      break;
    }

    const $ = cheerio.load(html);
    const items: Article[] = [];

    $('h3').each((_, el) => {
      const a = $(el).find('a').first();
      const href = a.attr('href');
      const title = a.text().trim();
      if (!href || !title) return;

      const articleUrl = href.startsWith('http') ? href : `${base}${href}`;

      let dateText = '';
      const parent = $(el).parent();
      parent.find('*').each((_, child) => {
        const t = $(child).text();
        if (/\d{1,2}\/\d{1,2}\/\d{4}/.test(t)) {
          dateText = t;
          return false;
        }
      });
      if (!dateText) {
        $(el)
          .siblings()
          .each((_, sib) => {
            const t = $(sib).text();
            if (/\d{1,2}\/\d{1,2}\/\d{4}/.test(t)) {
              dateText = t;
              return false;
            }
          });
      }

      items.push({
        title,
        url: articleUrl,
        date: parseDateUY(dateText),
        source: 'DGI',
      });
    });

    if (items.length === 0) break;

    const allKnown = items.every((item) => hashes[item.url]);
    articles.push(...items.filter((item) => !hashes[item.url]));
    if (allKnown) break;
  }

  return articles;
}

async function fetchBPS(hashes: Hashes, maxItems = 30): Promise<Article[]> {
  const base = 'https://www.bps.gub.uy';
  const url = `${base}/4810/novedades.html`;
  let html: string;
  try {
    html = await fetchHtml(url);
  } catch (err) {
    console.warn(`[BPS] Error fetching listing: ${(err as Error).message}`);
    return [];
  }

  const $ = cheerio.load(html);
  const articles: Article[] = [];

  $('h2').each((_, el) => {
    const a = $(el).find('a').first();
    const href = a.attr('href');
    const title = a.text().trim();
    if (!href || !title) return;

    const articleUrl = href.startsWith('http') ? href : `${base}${href}`;
    if (hashes[articleUrl]) return;

    let dateText = '';
    $(el)
      .parent()
      .find('*')
      .each((_, child) => {
        const t = $(child).text();
        if (/\d{1,2}\/\d{1,2}\/\d{4}/.test(t)) {
          dateText = t;
          return false;
        }
      });

    articles.push({
      title,
      url: articleUrl,
      date: parseDateUY(dateText),
      source: 'BPS',
    });
    if (articles.length >= maxItems) return false;
  });

  return articles;
}

function buildRawContent(article: Article, body: string): string {
  return `---
title: "${article.title.replace(/"/g, '\\"')}"
date: "${article.date}"
source: "${article.source}"
url: "${article.url}"
scraped_at: "${new Date().toISOString()}"
---

${body}
`;
}

export async function scrape(): Promise<{ newFiles: string[]; count: number }> {
  await ensureDir(RAW_DIR);
  const hashes = await readJsonSafe<Hashes>(HASHES_FILE, {});

  console.log('[scrape] Fetching DGI...');
  const dgiArticles = await fetchDGI(hashes);
  console.log(`[scrape] DGI: ${dgiArticles.length} artículos nuevos`);

  console.log('[scrape] Fetching BPS...');
  const bpsArticles = await fetchBPS(hashes);
  console.log(`[scrape] BPS: ${bpsArticles.length} artículos nuevos`);

  const allNew = [...dgiArticles, ...bpsArticles];
  const newFiles: string[] = [];

  for (const article of allNew) {
    console.log(`[scrape] Procesando: ${article.title.slice(0, 60)}`);
    const body = await fetchArticleBody(article.url, article.source);

    if (!body || body.length < 50) {
      console.warn(`[scrape] Cuerpo vacío para ${article.url}, saltando`);
      continue;
    }

    const contentHash = hash(body);
    const slug = slugify(article.title);
    const filename = `${article.date}_${slug}.md`;
    const filePath = join(RAW_DIR, filename);

    const content = buildRawContent(article, body);
    await writeFile(filePath, content, 'utf-8');

    hashes[article.url] = {
      hash: contentHash,
      slug,
      rawFile: filePath,
      source: article.source,
      firstSeen: new Date().toISOString(),
    };

    await writeJson(HASHES_FILE, hashes);
    newFiles.push(filePath);
  }

  console.log(`[scrape] ${newFiles.length} archivos nuevos guardados`);
  return { newFiles, count: newFiles.length };
}

if (import.meta.filename === process.argv[1]) {
  scrape().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
