/**
 * Noches y ayunas: cómo se comporta la glucosa cuando no hay comida ni insulina rápida «activa».
 *
 * Cálculo puro (sin Angular). Para cada noche se toma la ventana de 00:00 a 06:00 (o hasta la primera comida, dosis rápida o ración
 * extra del día, si es antes) y se descarta el comienzo mientras aún puede quedar efecto de la cena o de la última rápida de la
 * tarde anterior. Solo se valoran noches «limpias» con datos suficientes. Todo son OBSERVACIONES para comentar con el equipo médico:
 * nunca se sugiere cambiar una dosis.
 */
import { median } from './calibration';
import { UMBRAL_HIPER, UMBRAL_HIPO } from './evolution';
import { UMBRAL_HIPO_GRAVE, HYPO_MIN, AgpBin } from './agp';
import { DayRecord, Food, Settings } from './models';
import { dayEvents, sanitizeModel, horaAMinutos } from './predict';
import { quantile } from './predictor-eval';
import { addDays } from './util';

/** Fin de la noche si no hay antes ninguna comida o dosis (min). */
export const NIGHT_END = 360;
/** Minutos limpios mínimos para valorar una noche. */
export const MIN_CLEAN = 180;
/** Fracción mínima de la ventana con lecturas. */
export const MIN_NIGHT_COVERAGE = 0.7;
/** Noches limpias mínimas para sacar conclusiones. */
export const MIN_NIGHTS = 5;
/** Cambio durante la noche (mg/dL) a partir del cual se habla de subida o bajada, y fracción de noches que debe repetirse. */
export const UMBRAL_CAMBIO_NOCHE = 30;
export const FRACCION_NOCHES_PATRON = 0.6;
/** Noches con hipoglucemia a partir de las cuales se avisa. */
export const HYPO_NIGHTS_ALERT = 2;
const MAX_GAP = 20;

export interface Night {
  date: string;
  /** Ventana valorada (minutos del día). */
  start: number;
  end: number;
  readings: number;
  startG: number;
  endG: number;
  /** endG − startG (mg/dL), con medianas de 3 lecturas para no depender de un valor suelto. */
  change: number;
  min: number;
  max: number;
  /** % de lecturas por debajo de 70. */
  tbr: number;
  /** Hubo un episodio de al menos 15 min por debajo de 70 / por debajo de 54. */
  hypo: boolean;
  vlow: boolean;
  /** Glucosa justo antes de la primera comida o dosis de la mañana, si llevaba ≥ 3 h sin comer ni dosis. */
  fasting: number | null;
  /** Hora de la primera comida/dosis del día (min), o null. */
  firstEvent: number | null;
}

export interface NightSkip {
  date: string;
  reason: string;
}

export interface Finding {
  level: 'info' | 'atencion' | 'alerta';
  text: string;
}

export interface FastingSummary {
  n: number;
  median: number;
  p25: number;
  p75: number;
  high: number; // noches/ayunas > 180
  low: number; // < 70
}

export interface Overnight {
  nights: Night[];
  skipped: NightSkip[];
  /** Noches de la lista con subida (≥ UMBRAL_CAMBIO_NOCHE), bajada (≤ −UMBRAL_CAMBIO_NOCHE) o estables. */
  rising: number;
  falling: number;
  stable: number;
  hypoNights: number;
  vlowNights: number;
  medianChange: number | null;
  medianStart: number | null;
  medianEnd: number | null;
  fasting: FastingSummary | null;
  /** Perfil de las ventanas limpias, tramos de 30 min entre 00:00 y 06:00 (para dibujarlo). */
  profile: AgpBin[];
  findings: Finding[];
}

interface P {
  a: number;
  m: number;
  g: number;
}

function pointsOf(dia: DayRecord | undefined): P[] {
  const serieSensor = dia?.sensor;
  const out: P[] = [];
  if (!Array.isArray(serieSensor)) return out;
  for (let indice = 0; indice + 1 < serieSensor.length; indice += 2) if (Number.isFinite(serieSensor[indice]) && Number.isFinite(serieSensor[indice + 1]) && serieSensor[indice + 1] > 0) out.push({ a: serieSensor[indice], m: serieSensor[indice], g: serieSensor[indice + 1] });
  return out.sort((primero, segundo) => primero.m - segundo.m);
}

const medianOf = (valores: number[]): number => median(valores);

/** Hay algo anotado ese día (si no, no podemos fiarnos de que «no hubo comida»). */
const hasLog = (dia: DayRecord): boolean => (dia.meals ?? []).some((comida) => (comida.before?.units ?? 0) > 0 || (comida.items ?? []).length > 0 || comida.before?.value != null) || (dia.extras ?? []).length > 0;

export function analyzeNights(days: DayRecord[], from: string, to: string, ajustes: Settings, foods: Food[]): Overnight {
  const byDate = new Map(days.map((dia) => [dia.date, dia]));
  const model = sanitizeModel(ajustes.model);
  const nights: Night[] = [];
  const skipped: NightSkip[] = [];
  const winReadings: P[][] = [];

  for (const day of [...days].sort((primero, segundo) => primero.date.localeCompare(segundo.date))) {
    if (day.date < from || day.date > to) continue;
    const puntos = pointsOf(day);
    if (!puntos.length) continue;
    const diaAnterior = byDate.get(addDays(day.date, -1));
    if (!hasLog(day)) {
      skipped.push({ date: day.date, reason: 'sin comidas ni dosis anotadas ese día' });
      continue;
    }
    if (!diaAnterior || !hasLog(diaAnterior)) {
      skipped.push({ date: day.date, reason: 'sin registro de la tarde anterior' });
      continue;
    }

    // Efecto que aún puede quedar de la tarde anterior (en minutos de la madrugada de este día)
    const eventosDiaAnterior = dayEvents(diaAnterior, ajustes, foods);
    let start = 0;
    for (const eventoInsulina of eventosDiaAnterior.insulin) start = Math.max(start, eventoInsulina.t + model.diaMin - 1440);
    for (const eventoHidratos of eventosDiaAnterior.carbs) start = Math.max(start, eventoHidratos.t + Math.max(eventoHidratos.durationMin, model.carbMinFat) - 1440);
    // lo de este día: la ventana acaba en el primer evento
    const eventos = dayEvents(day, ajustes, foods);
    const times = [...eventos.insulin.map((eventoInsulina) => eventoInsulina.t), ...eventos.carbs.map((eventoHidratos) => eventoHidratos.t)];
    // las dosis o comidas con hora ilegible impiden saber cuándo empezó el día
    if (eventos.issues.some((incidencia) => /falta la hora/.test(incidencia.text))) {
      skipped.push({ date: day.date, reason: 'comidas o dosis sin hora' });
      continue;
    }
    const firstEvent = times.length ? Math.min(...times) : null;
    // un evento antes de las 06:00 de la propia noche: ventana hasta ahí
    const end = Math.min(NIGHT_END, firstEvent ?? NIGHT_END);
    start = Math.max(0, Math.ceil(start));
    if (end - start < MIN_CLEAN) {
      skipped.push({ date: day.date, reason: start > 0 ? 'quedaba efecto de la cena o de la insulina de la tarde' : 'comida o dosis demasiado temprana' });
      continue;
    }
    const ventana = puntos.filter((punto) => punto.m >= start && punto.m < end);
    const gaps: number[] = [];
    for (let indice = 1; indice < puntos.length; indice++) if (puntos[indice].m - puntos[indice - 1].m <= 30) gaps.push(puntos[indice].m - puntos[indice - 1].m);
    const interval = gaps.length ? Math.max(1, medianOf(gaps)) : 15;
    if (ventana.length < 6 || (ventana.length * interval) / (end - start) < MIN_NIGHT_COVERAGE) {
      skipped.push({ date: day.date, reason: 'faltan lecturas del sensor durante la noche' });
      continue;
    }

    const first3 = medianOf(ventana.slice(0, 3).map((punto) => punto.g));
    const last3 = medianOf(ventana.slice(-3).map((punto) => punto.g));
    const glucosas = ventana.map((punto) => punto.g);

    // episodios de hipoglucemia dentro de la ventana
    let hypo = false;
    let vlow = false;
    let tramoBajo: P[] = [];
    const close = () => {
      if (tramoBajo.length && tramoBajo[tramoBajo.length - 1].m - tramoBajo[0].m + interval >= HYPO_MIN) {
        hypo = true;
        if (tramoBajo.some((punto) => punto.g < UMBRAL_HIPO_GRAVE)) vlow = true;
      }
      tramoBajo = [];
    };
    for (let indice = 0; indice < ventana.length; indice++) {
      if (indice && ventana[indice].m - ventana[indice - 1].m > MAX_GAP) close();
      if (ventana[indice].g < UMBRAL_HIPO) tramoBajo.push(ventana[indice]);
      else close();
    }
    close();

    // ayunas: valor justo antes de la primera comida/dosis de la mañana
    let fasting: number | null = null;
    if (firstEvent !== null && firstEvent <= 720 && firstEvent - start >= MIN_CLEAN) {
      const glucosasPrevias = puntos.filter((punto) => punto.m >= firstEvent - 30 && punto.m < firstEvent).map((punto) => punto.g);
      if (glucosasPrevias.length) fasting = medianOf(glucosasPrevias);
    }

    nights.push({
      date: day.date,
      start,
      end,
      readings: ventana.length,
      startG: first3,
      endG: last3,
      change: last3 - first3,
      min: Math.min(...glucosas),
      max: Math.max(...glucosas),
      tbr: (100 * glucosas.filter((glucosa) => glucosa < UMBRAL_HIPO).length) / glucosas.length,
      hypo,
      vlow,
      fasting,
      firstEvent,
    });
    winReadings.push(ventana);
  }

  const cantidadNoches = nights.length;
  const rising = nights.filter((noche) => noche.change >= UMBRAL_CAMBIO_NOCHE).length;
  const falling = nights.filter((noche) => noche.change <= -UMBRAL_CAMBIO_NOCHE).length;
  const hypoNights = nights.filter((noche) => noche.hypo).length;
  const vlowNights = nights.filter((noche) => noche.vlow).length;
  const medianChange = cantidadNoches ? medianOf(nights.map((noche) => noche.change)) : null;
  const glucosasAyunas = nights.map((noche) => noche.fasting).filter((valor): valor is number => valor !== null).sort((primero, segundo) => primero - segundo);
  const fasting: FastingSummary | null = glucosasAyunas.length
    ? { n: glucosasAyunas.length, median: quantile(glucosasAyunas, 0.5), p25: quantile(glucosasAyunas, 0.25), p75: quantile(glucosasAyunas, 0.75), high: glucosasAyunas.filter((glucosa) => glucosa > UMBRAL_HIPER).length, low: glucosasAyunas.filter((glucosa) => glucosa < UMBRAL_HIPO).length }
    : null;

  // perfil de las ventanas limpias, tramos de 30 min
  const buckets: number[][] = Array.from({ length: 12 }, () => []);
  for (const ventanaNoche of winReadings) for (const punto of ventanaNoche) buckets[Math.min(11, Math.floor(punto.m / 30))].push(punto.g);
  const profile: AgpBin[] = buckets.map((glucosasTramo, indice) => {
    const sorted = [...glucosasTramo].sort((primero, segundo) => primero - segundo);
    const ok = sorted.length >= 4;
    const percentil = (fraccion: number) => (ok ? quantile(sorted, fraccion) : NaN);
    return { t: indice * 30, n: sorted.length, p5: percentil(0.05), p25: percentil(0.25), p50: percentil(0.5), p75: percentil(0.75), p95: percentil(0.95) };
  });

  const out: Overnight = {
    nights,
    skipped,
    rising,
    falling,
    stable: cantidadNoches - rising - falling,
    hypoNights,
    vlowNights,
    medianChange,
    medianStart: cantidadNoches ? medianOf(nights.map((noche) => noche.startG)) : null,
    medianEnd: cantidadNoches ? medianOf(nights.map((noche) => noche.endG)) : null,
    fasting,
    profile,
    findings: [],
  };
  out.findings = findingsOf(out);
  return out;
}

const formatoEntero = (valor: number): string => Math.round(valor).toLocaleString('es-ES');
const sign = (valor: number): string => (valor > 0 ? '+' : valor < 0 ? '−' : '') + formatoEntero(Math.abs(valor));
const TEAM = 'Es una observación para comentar con el equipo médico; no cambies ninguna dosis por tu cuenta.';

/** Frases prudentes a partir de las cifras. Solo se afirma algo si se repite en varias noches. */
export function findingsOf(resumenNoches: Overnight): Finding[] {
  const cantidadNoches = resumenNoches.nights.length;
  const hallazgos: Finding[] = [];
  if (cantidadNoches < MIN_NIGHTS) {
    hallazgos.push({
      level: 'info',
      text: `Solo hay ${cantidadNoches} ${cantidadNoches === 1 ? 'noche limpia' : 'noches limpias'}; hacen falta al menos ${MIN_NIGHTS} para ver si hay un patrón. Una noche es limpia si hay lecturas del sensor y no hay comida ni insulina rápida activa (también cuenta lo anotado la tarde anterior).`,
    });
  }
  // las bajadas se avisan siempre, aunque haya pocas noches
  if (resumenNoches.vlowNights > 0) {
    hallazgos.push({ level: 'alerta', text: `En ${resumenNoches.vlowNights} ${resumenNoches.vlowNights === 1 ? 'noche' : 'noches'} la glucosa bajó de 54 mg/dL durante al menos 15 minutos. ${TEAM}` });
  }
  if (resumenNoches.hypoNights >= HYPO_NIGHTS_ALERT || (cantidadNoches >= MIN_NIGHTS && resumenNoches.hypoNights / cantidadNoches >= 0.15 && resumenNoches.hypoNights > 0)) {
    hallazgos.push({
      level: 'alerta',
      text: `Hay hipoglucemias nocturnas (menos de 70 mg/dL) en ${resumenNoches.hypoNights} de ${cantidadNoches} noches. Si se repiten, la insulina lenta y la cena son de las cosas que el equipo suele revisar. ${TEAM}`,
    });
  } else if (resumenNoches.hypoNights === 1 && !resumenNoches.vlowNights) {
    hallazgos.push({ level: 'atencion', text: `En una noche hubo una bajada por debajo de 70 mg/dL. Con una sola no se puede hablar de patrón; conviene tenerlo presente si se repite.` });
  }
  if (cantidadNoches >= MIN_NIGHTS && resumenNoches.medianChange !== null) {
    if (resumenNoches.rising / cantidadNoches >= FRACCION_NOCHES_PATRON && resumenNoches.medianChange >= UMBRAL_CAMBIO_NOCHE) {
      hallazgos.push({
        level: 'atencion',
        text: `En ${resumenNoches.rising} de ${cantidadNoches} noches la glucosa sube durante la noche (mediana ${sign(resumenNoches.medianChange)} mg/dL entre el inicio y el final). Puede deberse a la cena, a la insulina lenta o a otros factores. ${TEAM}`,
      });
    } else if (resumenNoches.falling / cantidadNoches >= FRACCION_NOCHES_PATRON && resumenNoches.medianChange <= -UMBRAL_CAMBIO_NOCHE) {
      hallazgos.push({
        level: 'atencion',
        text: `En ${resumenNoches.falling} de ${cantidadNoches} noches la glucosa baja durante la noche (mediana ${sign(resumenNoches.medianChange)} mg/dL entre el inicio y el final). Puede deberse a la cena, a la insulina lenta o a otros factores. ${TEAM}`,
      });
    } else if (!resumenNoches.hypoNights) {
      hallazgos.push({ level: 'info', text: `No se aprecia una subida o bajada repetida durante la noche (mediana ${sign(resumenNoches.medianChange)} mg/dL).` });
    }
  }
  if (resumenNoches.fasting && resumenNoches.fasting.n >= MIN_NIGHTS) {
    const resumenAyunas = resumenNoches.fasting;
    hallazgos.push({
      level: resumenAyunas.high / resumenAyunas.n >= FRACCION_NOCHES_PATRON ? 'atencion' : 'info',
      text:
        `En ayunas (antes de la primera comida o dosis, con al menos 3 h sin comer) la mediana es ${formatoEntero(resumenAyunas.median)} mg/dL (la mitad de los días, entre ${formatoEntero(resumenAyunas.p25)} y ${formatoEntero(resumenAyunas.p75)}), con ${resumenAyunas.n} ${resumenAyunas.n === 1 ? 'día' : 'días'} valorados.` +
        (resumenAyunas.high / resumenAyunas.n >= FRACCION_NOCHES_PATRON ? ` En ${resumenAyunas.high} de ellos superó 180 mg/dL. ${TEAM}` : ''),
    });
  }
  return hallazgos;
}
