# contador

Monitor automático de normativa fiscal uruguaya (DGI + BPS). Detecta cambios en la normativa, evalúa su impacto sobre un perfil fiscal específico usando un modelo local vía Ollama como motor de análisis, y alerta sobre vencimientos próximos.

## Qué hace

1. **Scraping** — descarga novedades de DGI y BPS
2. **Detección de cambios** — usa hash SHA-256 para procesar solo documentos nuevos
3. **Calendario de vencimientos** — descarga y parsea el calendario de BPS (PDF) y DGI (HTML) para obtener fechas límite vigentes
4. **Clasificación** — un modelo local (Ollama) etiqueta cada documento (IVA / IRPF / BPS / vencimientos / irrelevante) y le asigna un score de relevancia
5. **Análisis de impacto** — el mismo modelo evalúa cada documento relevante contra tu perfil fiscal y produce un análisis estructurado
6. **Alertas** — imprime en consola los cambios normativos que requieren atención y los vencimientos próximos

## Setup

### Requisitos

- Node.js 24+
- pnpm
- [Ollama](https://ollama.com) con el modelo `gpt-oss:20b` disponible

### Instalación

```bash
pnpm install
```

### Perfil fiscal

Editá `data/perfil_fiscal.md` con tu situación fiscal real. Este archivo es el contexto que recibe el modelo para evaluar si un cambio normativo te afecta. Cuanto más preciso, mejor el análisis.

## Uso

### Pipeline completo

```bash
pnpm start
```

Ejecuta scraping → clasificación → análisis → alertas en secuencia. Sale con código `1` si hay alertas, `0` si no hay cambios relevantes (útil para cron).

Acepta `-m <modelo>` para elegir qué modelo de Ollama usar en clasificación y análisis:

```bash
pnpm start -m llama3.2
```

### Pasos individuales

```bash
pnpm scrape      # solo scraping de noticias DGI + BPS
pnpm calendario  # solo actualizar calendario de vencimientos
pnpm classify    # clasificar archivos en data/raw/ aún no clasificados
pnpm analyze     # analizar archivos clasificados con score >= 0.4
```

Todos los scripts aceptan `--dry-run` para omitir las llamadas a Ollama y verificar el pipeline sin costo.

`classify` y `analyze` (y por lo tanto `pnpm start`, que los invoca) aceptan `-m <modelo>` o `--model <modelo>` para especificar qué modelo de Ollama usar, por ejemplo:

```bash
pnpm classify -m mistral
pnpm analyze --model llama3.2
```

No hace falta el tag (`:latest` se asume si no se indica uno). Si el modelo indicado no está descargado, se pregunta si querés descargarlo antes de continuar. Por defecto usan `gpt-oss:20b`.

### Automatización con cron

Para ejecutar todos los días hábiles a las 8am:

```bash
0 8 * * 1-5 cd /ruta/al/proyecto && pnpm start >> /tmp/contador.log 2>&1
```

## Arquitectura

```
contador/
├── scripts/
│   ├── run.ts                  # orquestador principal
│   ├── scrape.ts               # scraper DGI + BPS (noticias)
│   ├── scrape_calendario.ts    # descarga y parsea calendarios BPS (PDF) y DGI (HTML)
│   ├── parse_vencimientos.ts   # lee los JSON del calendario y expone próximas fechas
│   ├── classify.ts             # clasificador de relevancia (Ollama)
│   ├── analyze.ts              # análisis de impacto (Ollama)
│   └── lib/
│       ├── slugify.ts          # normalización de nombres de archivo
│       ├── fs-helpers.ts
│       └── ollama-model.ts     # selección de modelo (-m) y descarga si falta
├── data/
│   ├── perfil_fiscal.md        # tu perfil fiscal (editar esto)
│   ├── hashes.json             # estado de documentos ya procesados
│   ├── raw/                    # documentos scrapeados en Markdown
│   ├── classified/             # resultados de clasificación en JSON
│   ├── interpretations/        # análisis de impacto por fecha
│   └── calendario/             # calendarios de vencimientos (generado, no commitear)
│       ├── bps_vencimientos.json
│       └── dgi_vencimientos.json
├── .oxlintrc.json
├── .oxfmtrc.json
├── lefthook.yml
├── tsconfig.json
└── package.json
```

### Flujo de datos

```
DGI / BPS (noticias)          BPS (PDF calendario)   DGI (HTML calendario)
       │                               │                       │
       ▼                               └──────────┬────────────┘
scrape.ts ──► data/raw/YYYY-MM-DD_<slug>.md        ▼
                        │               scrape_calendario.ts
                        ▼                          │
             classify.ts (Ollama)                  ▼
                        │               data/calendario/
                        ▼               bps_vencimientos.json
             data/classified/<slug>.json dgi_vencimientos.json
             { category, score, reasoning }        │
                        │               parse_vencimientos.ts
                   score >= 0.4?                   │
                        │               próximas fechas límite
                        ▼                          │
             analyze.ts (Ollama)                   │
             + data/perfil_fiscal.md               │
                        │                          │
                        ▼                          ▼
             data/interpretations/YYYY-MM-DD.md    │
                        │                          │
                   aplica = sí?              vence en ≤3 días (BPS)
                        │                   vence en ≤30 días (DGI)
                        └──────────┬────────────────┘
                                   ▼
                             ALERTA en consola
```

### Detección de cambios

`data/hashes.json` registra un hash SHA-256 por cada URL ya procesada. En cada ejecución, solo se descargan y procesan documentos cuya URL no está en el registro. Las actualizaciones de contenido en un mismo URL no se redetectan (comportamiento intencional para evitar análisis repetidos).

### Calendario de vencimientos

`scrape_calendario.ts` descarga y parsea dos fuentes:

| Fuente             | Tipo | Qué extrae                                                                                                         |
| ------------------ | ---- | ------------------------------------------------------------------------------------------------------------------ |
| BPS (`bps.gub.uy`) | PDF  | Fecha límite mensual de FONASA (columna "Pagos por Internet") para cada mes del año                                |
| DGI (`gub.uy`)     | HTML | Rango de presentación de declaración jurada anual IRPF/IVA (servicios personales fuera de relación de dependencia) |

Los resultados se guardan en `data/calendario/` y son leídos en cada ejecución por `parse_vencimientos.ts`, que determina:

- **BPS FONASA mensual** — próxima fecha límite a partir de hoy
- **DGI declaración anual** — período de presentación (`desde` / `hasta`)

Las alertas se disparan con:

- BPS FONASA: 3 días o menos antes del vencimiento
- DGI declaración: 30 días o menos antes del cierre del período

### Modelos usados

Ambas etapas usan [Ollama](https://ollama.com) corriendo localmente, por defecto con el modelo `gpt-oss:20b`. Se puede indicar otro modelo con `-m <modelo>` (ver [Pasos individuales](#pasos-individuales)).

| Etapa         | Modelo por defecto           |
| ------------- | ---------------------------- |
| Clasificación | `gpt-oss:20b` (Ollama local) |
| Análisis      | `gpt-oss:20b` (Ollama local) |

## Desarrollo

```bash
pnpm lint            # lint (oxlint, type-aware)
pnpm lint:fix         # lint + autofix
pnpm format           # format (oxfmt)
pnpm format:check     # verifica formato sin escribir
```

Un hook de pre-commit ([lefthook](https://github.com/evilmartians/lefthook)) corre lint + format automáticamente sobre los archivos modificados.
