import { analyze } from './analyze.js';
import type { Impact } from './analyze.js';
import { classify } from './classify.js';
import { getNextDueDates, isDueSoon } from './parse_vencimientos.js';
import type { NextDueDates } from './parse_vencimientos.js';
import { scrape } from './scrape.js';
import { scrapeCalendar } from './scrape_calendario.js';
import { verify } from './verify.js';

function shouldAlert(impact: Impact): boolean {
  return impact.aplica === 'sí' && impact.confianza !== 'baja';
}

function formatDueDateAlerts(dates: NextDueDates): string[] {
  const alerts: string[] = [];

  if (dates.bps_fonasa && isDueSoon(dates.bps_fonasa)) {
    alerts.push(`
╔══════════════════════════════════════════════════════════════╗
║  ⏰  Vencimiento próximo                                      ║
╚══════════════════════════════════════════════════════════════╝

Tipo:        BPS - FONASA
Fecha límite: ${dates.bps_fonasa}
Acción:      Pagar aporte mensual
`);
  }

  const dgiFrom = dates.dgi_declaration_from;
  const dgiUntil = dates.dgi_declaration_until;
  if (dgiUntil && isDueSoon(dgiUntil, 30)) {
    alerts.push(`
╔══════════════════════════════════════════════════════════════╗
║  📅  Declaración jurada IRPF/IVA                              ║
╚══════════════════════════════════════════════════════════════╝

Tipo:        DGI - IRPF/IVA Servicios Personales
Período:     Año anterior
Plazo:       ${dgiFrom ?? '?'} al ${dgiUntil}
Acción:      Presentar declaración jurada anual
`);
  }

  return alerts;
}

function formatAlert(impact: Impact): string {
  return `
╔══════════════════════════════════════════════════════════════╗
║  ⚠️  ALERTA: Cambio detectado                                ║
╚══════════════════════════════════════════════════════════════╝

Fuente:     ${impact.source}
Fecha:      ${impact.date}
Título:     ${impact.title}
URL:        ${impact.url}
Categoría:  ${impact.category}
Aplica:     ${impact.aplica}
Confianza:  ${impact.confianza}

Qué cambia: ${impact.queCambia}
Desde cuándo: ${impact.desdeCuando}
Acción requerida: ${impact.accion}
${impact.verdictChanged ? '(veredicto ajustado tras verificación adversarial)\n' : ''}
Resumen: ${impact.resumen}

Interpretación guardada en: ${impact.savedTo}
`;
}

async function main(): Promise<void> {
  console.log('=== CONTADOR — Monitor Fiscal Uruguay ===');
  console.log(`Fecha: ${new Date().toISOString().slice(0, 10)}\n`);

  console.log('--- PASO 1: Scraping ---');
  const { newFiles } = await scrape();

  console.log('\n--- PASO 1b: Calendario de vencimientos ---');
  await scrapeCalendar();
  const dueDates = await getNextDueDates();
  console.log(
    `  BPS FONASA (mensual):     ${dueDates.bps_fonasa ?? 'sin datos'}`,
  );
  console.log(
    `  DGI Declaración (desde):  ${dueDates.dgi_declaration_from ?? 'sin datos'}`,
  );
  console.log(
    `  DGI Declaración (hasta):  ${dueDates.dgi_declaration_until ?? 'sin datos'}`,
  );

  console.log('\n--- PASO 2: Clasificación ---');
  const classified = await classify(newFiles);

  const relevant = classified.filter(
    (item) => item.category !== 'irrelevante' && item.score >= 0.4,
  );
  console.log(
    `\nRelevantes para análisis: ${relevant.length} / ${classified.length}`,
  );

  if (relevant.length > 0) {
    console.log('  Documentos relevantes:');
    for (const item of relevant) {
      console.log(
        `  [${item.category}] (${item.score.toFixed(2)}) ${item.title?.slice(0, 60)}`,
      );
    }
  }

  console.log('\n--- PASO 3: Análisis de impacto ---');
  const analyzed = await analyze(relevant);

  console.log('\n--- PASO 3b: Verificación adversarial ---');
  const impacts = await verify(analyzed);

  console.log('\n--- PASO 4: Alertas ---');
  const impactAlerts = impacts.filter(shouldAlert);
  const dueDateAlerts = formatDueDateAlerts(dueDates);

  if (impactAlerts.length === 0 && dueDateAlerts.length === 0) {
    console.log('✅ Sin alertas. Todo sigue igual.');
  } else {
    for (const alert of impactAlerts) {
      console.log(formatAlert(alert));
    }
    for (const alert of dueDateAlerts) {
      console.log(alert);
    }
  }

  const totalAlerts = impactAlerts.length + dueDateAlerts.length;
  console.log(`\n=== FIN — ${totalAlerts} alerta(s) ===`);

  process.exit(totalAlerts > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('[run] Error fatal:', err);
  process.exit(1);
});
