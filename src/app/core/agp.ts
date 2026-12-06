/**
 * Informe de glucosa para la consulta: tiempo en rango, media, GMI, variabilidad y perfil ambulatorio de glucosa (AGP).
 *
 * Cálculo puro (sin Angular). Solo usa la serie continua del sensor (`DayRecord.sensor`): las mediciones manuales no se mezclan
 * porque no están repartidas de forma uniforme y sesgarían la media y el tiempo en rango.
 * Los objetivos son los del consenso internacional sobre métricas de monitorización continua (Battelino et al., Diabetes Care 2019);
 * son orientativos, los objetivos de cada niño los fija su equipo médico.
 */
import { median } from './calibration';
import { UMBRAL_HIPER, UMBRAL_HIPO } from './evolution';
import { DayRecord } from './models';
import { quantile } from './predictor-eval';
import { addDays, textoAFecha } from './util';

export const UMBRAL_HIPO_GRAVE = 54;
export const UMBRAL_HIPER_GRAVE = 250;
/** Un episodio de hipoglucemia dura al menos esto (min). */
export const HYPO_MIN = 15;
/** Lecturas mínimas por tramo de 30 min para dibujar su percentil en el AGP. */
export const AGP_MIN_N = 6;
export const AGP_BIN = 30;
/** Cobertura mínima de datos del consenso (fracción del periodo) y días recomendados. */
export const MIN_COVERAGE = 0.7;
export const CONSENSUS_DAYS = 14;
/** Si entre dos lecturas pasa más de esto (min), no se consideran del mismo tramo continuo. */
const MAX_GAP = 20;

interface P {
  /** Minutos absolutos: nº de día × 1440 + minuto del día. */
  a: number;
  /** Minuto del día. */
  m: number;
  g: number;
  date: string;
}

function dayNum(date: string): number {
  const fecha = textoAFecha(date);
  return Math.round(Date.UTC(fecha.getFullYear(), fecha.getMonth(), fecha.getDate()) / 86400000);
}

/** Lecturas del sensor de los días entre `from` y `to` (incluidos), ordenadas. */
export function sensorPoints(days: DayRecord[], from: string, to: string): P[] {
  const out: P[] = [];
  for (const dia of days) {
    if (dia.date < from || dia.date > to || !Array.isArray(dia.sensor)) continue;
    const numeroDia = dayNum(dia.date);
    const serieSensor = dia.sensor;
    for (let indice = 0; indice + 1 < serieSensor.length; indice += 2) {
      const minutoDelDia = serieSensor[indice];
      const glucosa = serieSensor[indice + 1];
      if (Number.isFinite(minutoDelDia) && Number.isFinite(glucosa) && minutoDelDia >= 0 && minutoDelDia < 1440 && glucosa > 0) out.push({ a: numeroDia * 1440 + minutoDelDia, m: minutoDelDia, g: glucosa, date: dia.date });
    }
  }
  return out.sort((primero, segundo) => primero.a - segundo.a);
}

/** Último día con lecturas del sensor (o null). */
export function lastSensorDate(days: DayRecord[]): string | null {
  let best: string | null = null;
  for (const dia of days) if (Array.isArray(dia.sensor) && dia.sensor.length >= 2 && (!best || dia.date > best)) best = dia.date;
  return best;
}

/** Intervalo habitual entre lecturas (min): el del propio archivo, redondeado a 1, 5, 10 o 15. */
export function readingInterval(puntos: P[]): number {
  const gaps: number[] = [];
  for (let indice = 1; indice < puntos.length; indice++) {
    const separacion = puntos[indice].a - puntos[indice - 1].a;
    if (separacion > 0 && separacion <= 30) gaps.push(separacion);
  }
  if (!gaps.length) return 15;
  const intervaloMediano = median(gaps);
  return [1, 5, 10, 15].reduce((mejor, candidato) => (Math.abs(candidato - intervaloMediano) < Math.abs(mejor - intervaloMediano) ? candidato : mejor), 15);
}

const porcentaje = (cantidad: number, total: number): number => (total ? (100 * cantidad) / total : 0);

export interface Tir {
  vlow: number; // < 54
  low: number; // 54–69
  range: number; // 70–180
  high: number; // 181–250
  vhigh: number; // > 250
  /** < 70 en total y > 180 en total. */
  below: number;
  above: number;
}

export interface Summary {
  from: string;
  to: string;
  /** Días del periodo y días con alguna lectura. */
  nDays: number;
  daysWithData: number;
  readings: number;
  interval: number;
  /** Fracción del periodo con datos (0–1). */
  coverage: number;
  mean: number;
  sd: number;
  cv: number;
  gmi: number;
  min: number;
  max: number;
  tir: Tir;
  /** Datos suficientes según el consenso: ≥ 70 % del periodo (y se avisa si son menos de 14 días). */
  enough: boolean;
}

/** GMI (indicador de gestión de glucosa, %) a partir de la media en mg/dL. */
export const gmiOf = (meanMgdl: number): number => 3.31 + 0.02392 * meanMgdl;

function tirOf(glucosas: number[]): Tir {
  const cantidadLecturas = glucosas.length;
  const contar = (condicion: (glucosa: number) => boolean) => glucosas.filter(condicion).length;
  const porcentajeHipoGrave = porcentaje(contar((glucosa) => glucosa < UMBRAL_HIPO_GRAVE), cantidadLecturas);
  const porcentajeBajo = porcentaje(contar((glucosa) => glucosa >= UMBRAL_HIPO_GRAVE && glucosa < UMBRAL_HIPO), cantidadLecturas);
  const porcentajeEnRango = porcentaje(contar((glucosa) => glucosa >= UMBRAL_HIPO && glucosa <= UMBRAL_HIPER), cantidadLecturas);
  const porcentajeAlto = porcentaje(contar((glucosa) => glucosa > UMBRAL_HIPER && glucosa <= UMBRAL_HIPER_GRAVE), cantidadLecturas);
  const porcentajeAltoGrave = porcentaje(contar((glucosa) => glucosa > UMBRAL_HIPER_GRAVE), cantidadLecturas);
  return { vlow: porcentajeHipoGrave, low: porcentajeBajo, range: porcentajeEnRango, high: porcentajeAlto, vhigh: porcentajeAltoGrave, below: porcentajeHipoGrave + porcentajeBajo, above: porcentajeAlto + porcentajeAltoGrave };
}

/** Resumen de glucosa del periodo [from, to]; null si no hay lecturas. */
export function summarize(days: DayRecord[], from: string, to: string): Summary | null {
  const puntos = sensorPoints(days, from, to);
  if (!puntos.length) return null;
  const glucosas = puntos.map((punto) => punto.g);
  const interval = readingInterval(puntos);
  const nDays = dayNum(to) - dayNum(from) + 1;
  // el último día puede estar a medias (importado a media jornada): solo cuenta hasta su última lectura
  const ultimoPunto = puntos[puntos.length - 1];
  const lastIsTo = ultimoPunto.date === to;
  const expected = (nDays - 1) * 1440 + (lastIsTo ? Math.min(1440, ultimoPunto.m + interval) : 1440);
  const coverage = Math.min(1, (puntos.length * interval) / Math.max(interval, expected));
  const mean = glucosas.reduce((acumulado, valor) => acumulado + valor, 0) / glucosas.length;
  const desviacion = Math.sqrt(glucosas.reduce((acumulado, glucosa) => acumulado + (glucosa - mean) ** 2, 0) / glucosas.length);
  return {
    from,
    to,
    nDays,
    daysWithData: new Set(puntos.map((punto) => punto.date)).size,
    readings: puntos.length,
    interval,
    coverage,
    mean,
    sd: desviacion,
    cv: mean > 0 ? (100 * desviacion) / mean : 0,
    gmi: gmiOf(mean),
    min: Math.min(...glucosas),
    max: Math.max(...glucosas),
    tir: tirOf(glucosas),
    enough: coverage >= MIN_COVERAGE,
  };
}

/* ---------------- objetivos del consenso ---------------- */

export interface Target {
  key: string;
  label: string;
  value: string;
  goal: string;
  /** true = dentro del objetivo; null = sin objetivo numérico. */
  ok: boolean | null;
}

const formatoEntero = (valor: number): string => Math.round(valor).toLocaleString('es-ES');
const formatoUnDecimal = (valor: number): string => valor.toLocaleString('es-ES', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function targets(resumen: Summary): Target[] {
  return [
    { key: 'range', label: 'En rango (70–180)', value: `${formatoEntero(resumen.tir.range)} %`, goal: 'más del 70 %', ok: resumen.tir.range > 70 },
    { key: 'below', label: 'Por debajo de 70', value: `${formatoUnDecimal(resumen.tir.below)} %`, goal: 'menos del 4 %', ok: resumen.tir.below < 4 },
    { key: 'vlow', label: 'Por debajo de 54', value: `${formatoUnDecimal(resumen.tir.vlow)} %`, goal: 'menos del 1 %', ok: resumen.tir.vlow < 1 },
    { key: 'above', label: 'Por encima de 180', value: `${formatoEntero(resumen.tir.above)} %`, goal: 'menos del 25 %', ok: resumen.tir.above < 25 },
    { key: 'vhigh', label: 'Por encima de 250', value: `${formatoUnDecimal(resumen.tir.vhigh)} %`, goal: 'menos del 5 %', ok: resumen.tir.vhigh < 5 },
    { key: 'cv', label: 'Variabilidad (CV)', value: `${formatoEntero(resumen.cv)} %`, goal: '36 % o menos', ok: resumen.cv <= 36 },
  ];
}

/* ---------------- hipoglucemias ---------------- */

export interface HypoSummary {
  /** Episodios de al menos HYPO_MIN minutos por debajo de 70 y los que bajaron de 54. */
  events: number;
  severe: number;
  /** Minutos totales por debajo de 70 (episodios) y duración media. */
  minutes: number;
  meanMin: number | null;
  longest: number;
  /** Por franja del comienzo: madrugada 0–6, mañana 6–12, tarde 12–18, noche 18–24. */
  byPart: number[];
}

export const HYPO_PARTS = ['Madrugada (0–6 h)', 'Mañana (6–12 h)', 'Tarde (12–18 h)', 'Noche (18–24 h)'];

export function hypoEvents(days: DayRecord[], from: string, to: string): HypoSummary {
  const puntos = sensorPoints(days, from, to);
  const interval = readingInterval(puntos);
  const out: HypoSummary = { events: 0, severe: 0, minutes: 0, meanMin: null, longest: 0, byPart: [0, 0, 0, 0] };
  let tramoBajo: P[] = [];
  const close = () => {
    if (!tramoBajo.length) return;
    const duracion = tramoBajo[tramoBajo.length - 1].a - tramoBajo[0].a + interval;
    if (duracion >= HYPO_MIN) {
      out.events++;
      out.minutes += duracion;
      out.longest = Math.max(out.longest, duracion);
      if (tramoBajo.some((punto) => punto.g < UMBRAL_HIPO_GRAVE)) out.severe++;
      out.byPart[Math.min(3, Math.floor(tramoBajo[0].m / 360))]++;
    }
    tramoBajo = [];
  };
  let puntoAnterior: P | null = null;
  for (const punto of puntos) {
    // un hueco largo cierra el episodio (no sabemos qué pasó en medio)
    if (puntoAnterior && punto.a - puntoAnterior.a > MAX_GAP) close();
    if (punto.g < UMBRAL_HIPO) tramoBajo.push(punto);
    else close();
    puntoAnterior = punto;
  }
  close();
  out.meanMin = out.events ? out.minutes / out.events : null;
  return out;
}

/* ---------------- perfil ambulatorio (AGP) ---------------- */

export interface AgpBin {
  /** Minuto del día en que empieza el tramo. */
  t: number;
  n: number;
  p5: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
}

/** Perfil de glucosa por hora del día: mediana y rangos habituales (25–75 y 5–95) de todos los días a la vez. */
export function agpProfile(days: DayRecord[], from: string, to: string, minutosPorTramo = AGP_BIN, lecturasMinimas = AGP_MIN_N): AgpBin[] {
  const puntos = sensorPoints(days, from, to);
  const cantidadTramos = Math.floor(1440 / minutosPorTramo);
  const buckets: number[][] = Array.from({ length: cantidadTramos }, () => []);
  for (const punto of puntos) buckets[Math.min(cantidadTramos - 1, Math.floor(punto.m / minutosPorTramo))].push(punto.g);
  return buckets.map((glucosasTramo, indice) => {
    const ordenadas = [...glucosasTramo].sort((primero, segundo) => primero - segundo);
    const ok = ordenadas.length >= lecturasMinimas;
    return {
      t: indice * minutosPorTramo,
      n: ordenadas.length,
      p5: ok ? quantile(ordenadas, 0.05) : NaN,
      p25: ok ? quantile(ordenadas, 0.25) : NaN,
      p50: ok ? quantile(ordenadas, 0.5) : NaN,
      p75: ok ? quantile(ordenadas, 0.75) : NaN,
      p95: ok ? quantile(ordenadas, 0.95) : NaN,
    };
  });
}

/* ---------------- por semanas ---------------- */

export interface Block {
  from: string;
  to: string;
  summary: Summary | null;
}

/** Trozos de `size` días hacia atrás desde `to` (el más reciente primero). */
export function blocks(days: DayRecord[], to: string, nDays: number, size = 7): Block[] {
  const out: Block[] = [];
  const first = addDays(to, -(nDays - 1));
  let end = to;
  while (end >= first) {
    const start = addDays(end, -(size - 1)) < first ? first : addDays(end, -(size - 1));
    out.push({ from: start, to: end, summary: summarize(days, start, end) });
    end = addDays(start, -1);
  }
  return out;
}

/* ---------------- informe completo ---------------- */

export interface Report {
  summary: Summary | null;
  targets: Target[];
  hypos: HypoSummary | null;
  agp: AgpBin[];
  /** Comparación por semanas (solo con periodos de más de 7 días). */
  weeks: Block[];
  notes: string[];
}

/** Informe de los `nDays` días que terminan en `to` (normalmente el último día con datos del sensor). */
export function buildReport(days: DayRecord[], to: string, nDays: number): Report {
  const from = addDays(to, -(nDays - 1));
  const summary = summarize(days, from, to);
  const notes: string[] = [];
  if (!summary) {
    return { summary, targets: [], hypos: null, agp: [], weeks: [], notes: ['No hay lecturas del sensor en este periodo. Importa el CSV del monitor en la pestaña Monitor.'] };
  }
  if (!summary.enough) {
    notes.push(`Solo hay datos del ${formatoEntero(summary.coverage * 100)} % del periodo (el consenso pide al menos el 70 %): las cifras pueden no representar bien lo que pasa de verdad.`);
  }
  if (summary.nDays < CONSENSUS_DAYS) {
    notes.push(`El periodo es de ${summary.nDays} días; el consenso recomienda ${CONSENSUS_DAYS} para valorar la glucosa.`);
  }
  return {
    summary,
    targets: targets(summary),
    hypos: hypoEvents(days, from, to),
    agp: agpProfile(days, from, to),
    weeks: nDays > 7 ? blocks(days, to, nDays) : [],
    notes,
  };
}
