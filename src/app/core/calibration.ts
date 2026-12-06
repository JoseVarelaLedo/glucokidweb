import { analyzeDay, horaAMinutos } from './predict';
import { Arrow, DayRecord, Food, Settings } from './models';
import { seriesPoints } from './libre-import';
import { textoAFecha } from './util';

/**
 * Fiabilidad del monitor frente a las glucemias capilares.
 *
 * Idea: cada capilar con una lectura del monitor muy cercana en el tiempo forma un PAR. De los pares se aprende, con
 * estadística robusta y prudente, cuánto y en qué condiciones difiere el monitor del capilar (nivel de glucemia, flecha de
 * tendencia, día de vida del sensor). El aprendizaje se VALIDA contra los datos que aún no había visto («walk-forward»)
 * y solo se muestran avisos en las lecturas cuando esa validación demuestra una mejora real.
 *
 * El modelo predictivo de insulina e hidratos NO se usa como verdad: solo se contrasta, para ver con qué fiabilidad coincide.
 * Todo es informativo: no sustituye al capilar ni a la valoración del equipo médico.
 */

/* ---------------- parámetros (prudentes a propósito) ---------------- */

/** Máxima separación en minutos entre un capilar y la lectura del monitor con la que se empareja. */
export const PAIR_MAX_GAP_MIN = 10;
/** Días hacia atrás que se usan para aprender (el sensor, el niño y su pauta cambian con el tiempo). */
export const WINDOW_DAYS = 180;
/** Pares mínimos para empezar a estimar nada. */
export const MIN_PAIRS = 25;
/** Pares mínimos para poder dar un aviso en las lecturas. */
export const MIN_RELIABLE = 50;
/** Pares «futuros» mínimos sobre los que se comprueba el aprendizaje. */
export const MIN_BACKTEST = 20;
/** Mejora mínima del error medio (frente al monitor sin corregir) para considerar fiable la corrección. */
export const MIN_IMPROVEMENT = 0.1;
/** Pares mínimos para enseñar el sesgo de un subgrupo (zona, flecha, día de sensor). */
export const MIN_GROUP = 15;
/** Diferencia mínima (mg/dL) que merece un aviso. */
export const MIN_RELEVANT_DIFF = 6;
/** Fuerza con la que cada factor se acerca a «cero» cuando tiene pocos datos (equivale a K pares ficticios sin sesgo). */
const SHRINK_K = 10;
/** Un sensor dura como mucho ~15 días: pasado ese tiempo se asume que no se anotó el cambio. */
export const MAX_SENSOR_DAYS = 16;

/* ---------------- tipos ---------------- */

export type Zone = 'baja' | 'rango' | 'alta';
export type ArrowGroup = 'estable' | 'sube' | 'baja' | 'sin';
export type SensorBand = 'inicio' | 'medio' | 'final' | 'sin';

export const ZONE_LABEL: Record<Zone, string> = { baja: 'Monitor por debajo de 80', rango: 'Monitor entre 80 y 180', alta: 'Monitor por encima de 180' };
export const ARROW_LABEL: Record<ArrowGroup, string> = { estable: 'Estable (→)', sube: 'Subiendo (↑ ↗)', baja: 'Bajando (↓ ↘)', sin: 'Sin flecha' };
export const BAND_LABEL: Record<SensorBand, string> = {
  inicio: 'Sensor: días 1–2',
  medio: 'Sensor: días 3–9',
  final: 'Sensor: día 10 en adelante',
  sin: 'Sensor sin anotar',
};

export interface Context {
  zone: Zone;
  arrow: ArrowGroup;
  band: SensorBand;
}

export interface Pair extends Context {
  date: string;
  t: number; // minuto del día del capilar
  cap: number;
  mon: number;
  /** monitor − capilar (positivo: el monitor marca de más). */
  diff: number;
  gap: number; // minutos entre ambas mediciones
  arrowRaw: Arrow | null;
  sensorDay: number | null;
  /** Valor que el modelo predictivo esperaba en ese momento (si lo cubría). */
  pred?: number | null;
  /** De dónde sale la lectura del monitor: anotada a mano o serie continua importada del CSV (en ese caso la flecha es calculada). */
  src?: 'manual' | 'sensor';
}

/* ---------------- sensor ---------------- */

export function daysBetween(fechaInicio: string, fechaFin: string): number {
  return Math.round((textoAFecha(fechaFin).getTime() - textoAFecha(fechaInicio).getTime()) / 86400000);
}

/** Día de vida del sensor en una fecha (1 = día del cambio), o null si no se conoce. */
export function sensorDayOf(date: string, changes: readonly string[] | undefined): number | null {
  let last: string | null = null;
  for (const fechaCambio of changes ?? []) if (fechaCambio <= date && (last === null || fechaCambio > last)) last = fechaCambio;
  if (last === null) return null;
  const diaDeSensor = daysBetween(last, date) + 1;
  return diaDeSensor <= MAX_SENSOR_DAYS ? diaDeSensor : null;
}

export const bandOf = (day: number | null): SensorBand => (day === null ? 'sin' : day <= 2 ? 'inicio' : day <= 9 ? 'medio' : 'final');
export const zoneOf = (monitor: number): Zone => (monitor < 80 ? 'baja' : monitor <= 180 ? 'rango' : 'alta');
export const arrowGroupOf = (flecha: Arrow | null | undefined): ArrowGroup =>
  !flecha ? 'sin' : flecha === 'flat' ? 'estable' : flecha === 'up' || flecha === 'upRight' ? 'sube' : 'baja';

export function contextOf(value: number, arrow: Arrow | null | undefined, date: string, sensors: readonly string[] | undefined): Context {
  return { zone: zoneOf(value), arrow: arrowGroupOf(arrow), band: bandOf(sensorDayOf(date, sensors)) };
}

/* ---------------- estadística robusta ---------------- */

export function median(valores: number[]): number {
  if (!valores.length) return NaN;
  const ordenados = [...valores].sort((primero, segundo) => primero - segundo);
  const mitad = ordenados.length >> 1;
  return ordenados.length % 2 ? ordenados[mitad] : (ordenados[mitad - 1] + ordenados[mitad]) / 2;
}
/** Desviación típica robusta (MAD escalada). */
export function robustSd(valores: number[]): number {
  if (valores.length < 2) return 0;
  const mediana = median(valores);
  return 1.4826 * median(valores.map((valor) => Math.abs(valor - mediana)));
}
const mean = (valores: number[]): number => (valores.length ? valores.reduce((acumulado, elemento) => acumulado + elemento, 0) / valores.length : NaN);

/* ---------------- pares ---------------- */

interface Pt {
  t: number;
  v: number;
  arrow: Arrow | null;
}

function dayPoints(dia: DayRecord): { mon: Pt[]; cap: Pt[] } {
  const lecturasMonitor: Pt[] = [];
  const lecturasCapilar: Pt[] = [];
  const add = (list: Pt[], time: string | null | undefined, valor: number | null | undefined, arrow: Arrow | null | undefined) => {
    const minutoDelDia = horaAMinutos(time);
    if (minutoDelDia !== null && typeof valor === 'number' && Number.isFinite(valor) && valor > 0) list.push({ t: minutoDelDia, v: valor, arrow: arrow ?? null });
  };
  for (const comida of dia.meals ?? []) {
    add(lecturasMonitor, comida.before?.time, comida.before?.value, comida.before?.arrow);
    add(lecturasMonitor, comida.after?.time, comida.after?.value, comida.after?.arrow);
  }
  for (const extra of dia.extras ?? []) add(extra.source === 'capilar' ? lecturasCapilar : lecturasMonitor, extra.time, extra.value, extra.arrow);
  for (const actividad of dia.activities ?? []) {
    add(lecturasMonitor, actividad.start, actividad.before?.value, actividad.before?.arrow);
    add(lecturasMonitor, actividad.end, actividad.after?.value, actividad.after?.arrow);
  }
  return { mon: lecturasMonitor, cap: lecturasCapilar };
}

/** Umbrales de tendencia (mg/dL por minuto) con los que los sensores Libre dibujan las flechas. */
function arrowFromRate(pendiente: number): Arrow {
  if (pendiente > 2) return 'up';
  if (pendiente > 1) return 'upRight';
  if (pendiente >= -1) return 'flat';
  if (pendiente >= -2) return 'downRight';
  return 'down';
}

/**
 * Valor de la serie continua del sensor en el minuto t. Si hay lectura antes y después a no más de PAIR_MAX_GAP_MIN minutos, se interpola
 * entre ellas; si no, vale la más cercana dentro de ese margen. null si el sensor no tenía datos en esa ventana.
 */
export function sensorAt(series: ReadonlyArray<{ t: number; g: number }>, minutoDelDia: number): { v: number; gap: number } | null {
  if (!series.length) return null;
  let indiceInferior = 0;
  let indiceSuperior = series.length;
  while (indiceInferior < indiceSuperior) {
    const indiceMedio = (indiceInferior + indiceSuperior) >> 1;
    if (series[indiceMedio].t < minutoDelDia) indiceInferior = indiceMedio + 1;
    else indiceSuperior = indiceMedio;
  }
  const after = series[indiceInferior]; // primera con t >= t
  const before = indiceInferior > 0 ? series[indiceInferior - 1] : undefined;
  const distanciaPosterior = after ? after.t - minutoDelDia : Infinity;
  const distanciaAnterior = before ? minutoDelDia - before.t : Infinity;
  if (after && distanciaPosterior === 0) return { v: after.g, gap: 0 };
  if (before && after && distanciaPosterior <= PAIR_MAX_GAP_MIN && distanciaAnterior <= PAIR_MAX_GAP_MIN) {
    const fraccion = (minutoDelDia - before.t) / (after.t - before.t);
    return { v: before.g + (after.g - before.g) * fraccion, gap: Math.min(distanciaPosterior, distanciaAnterior) };
  }
  const near = distanciaPosterior <= distanciaAnterior ? after : before;
  const distancia = Math.min(distanciaPosterior, distanciaAnterior);
  return near && distancia <= PAIR_MAX_GAP_MIN ? { v: near.g, gap: distancia } : null;
}

/** Flecha calculada con la pendiente de los 15 minutos anteriores (null si no hay lectura en esa ventana). */
function sensorArrow(series: ReadonlyArray<{ t: number; g: number }>, minutoDelDia: number, glucemiaActual: number): Arrow | null {
  const glucosaHaceQuinceMin = sensorAt(series, minutoDelDia - 15);
  return glucosaHaceQuinceMin && glucosaHaceQuinceMin.gap <= 5 ? arrowFromRate((glucemiaActual - glucosaHaceQuinceMin.v) / 15) : null;
}

/** Empareja cada capilar con la lectura del monitor más cercana (como mucho a PAIR_MAX_GAP_MIN minutos; cada una se usa una vez). */
export function collectPairs(days: DayRecord[], sensors: readonly string[] | undefined): Pair[] {
  const out: Pair[] = [];
  for (const dia of days) {
    const { mon: lecturasMonitor, cap: lecturasCapilar } = dayPoints(dia);
    const series = seriesPoints(dia.sensor);
    if (!lecturasCapilar.length || (!lecturasMonitor.length && !series.length)) continue;
    const used = new Set<number>();
    // primero los emparejamientos más cercanos
    const cands: Array<{ ci: number; mi: number; gap: number }> = [];
    lecturasCapilar.forEach((capilar, indiceCapilar) => lecturasMonitor.forEach((lecturaMonitor, indiceMonitor) => {
      const gap = Math.abs(capilar.t - lecturaMonitor.t);
      if (gap <= PAIR_MAX_GAP_MIN) cands.push({ ci: indiceCapilar, mi: indiceMonitor, gap });
    }));
    cands.sort((primero, segundo) => primero.gap - segundo.gap);
    const doneCap = new Set<number>();
    for (const candidato of cands) {
      if (doneCap.has(candidato.ci) || used.has(candidato.mi)) continue;
      doneCap.add(candidato.ci);
      used.add(candidato.mi);
      const capilar = lecturasCapilar[candidato.ci];
      const lecturaMonitor = lecturasMonitor[candidato.mi];
      const diaDeSensor = sensorDayOf(dia.date, sensors);
      out.push({
        date: dia.date,
        t: capilar.t,
        cap: capilar.v,
        mon: lecturaMonitor.v,
        diff: lecturaMonitor.v - capilar.v,
        gap: candidato.gap,
        arrowRaw: lecturaMonitor.arrow,
        sensorDay: diaDeSensor,
        zone: zoneOf(lecturaMonitor.v),
        arrow: arrowGroupOf(lecturaMonitor.arrow),
        band: bandOf(diaDeSensor),
        src: 'manual',
      });
    }
    // Los capilares que no tienen lectura anotada del monitor cerca se emparejan con la serie continua importada del CSV.
    lecturasCapilar.forEach((capilar, indiceCapilar) => {
      if (doneCap.has(indiceCapilar) || !series.length) return;
      const at = sensorAt(series, capilar.t);
      if (!at) return;
      const valorRedondeado = Math.round(at.v);
      const diaDeSensor = sensorDayOf(dia.date, sensors);
      const arrow = sensorArrow(series, capilar.t, at.v);
      out.push({
        date: dia.date,
        t: capilar.t,
        cap: capilar.v,
        mon: valorRedondeado,
        diff: valorRedondeado - capilar.v,
        gap: at.gap,
        arrowRaw: arrow,
        sensorDay: diaDeSensor,
        zone: zoneOf(valorRedondeado),
        arrow: arrowGroupOf(arrow),
        band: bandOf(diaDeSensor),
        src: 'sensor',
      });
    });
  }
  return out.sort((primero, segundo) => primero.date.localeCompare(segundo.date) || primero.t - segundo.t);
}

/** Añade a cada par lo que el modelo predictivo esperaba en ese momento (solo para contrastar; no se usa para corregir). */
export function attachPredictions(pairs: Pair[], days: DayRecord[], ajustes: Settings, foods: Food[]): void {
  const byDate = new Map(days.map((dia) => [dia.date, dia]));
  const cache = new Map<string, ReturnType<typeof analyzeDay> | null>();
  for (const par of pairs) {
    let analisis = cache.get(par.date);
    if (analisis === undefined) {
      const dia = byDate.get(par.date);
      try {
        analisis = dia ? analyzeDay(dia, ajustes, foods) : null;
      } catch {
        analisis = null;
      }
      cache.set(par.date, analisis);
    }
    par.pred = null;
    if (!analisis) continue;
    for (const episodio of analisis.episodes) {
      const puntos = episodio.points;
      if (puntos.length < 2 || par.t < puntos[0].t || par.t > puntos[puntos.length - 1].t) continue;
      for (let indice = 1; indice < puntos.length; indice++) {
        if (par.t <= puntos[indice].t) {
          const puntoAnterior = puntos[indice - 1];
          const puntoSiguiente = puntos[indice];
          const fraccion = puntoSiguiente.t === puntoAnterior.t ? 0 : (par.t - puntoAnterior.t) / (puntoSiguiente.t - puntoAnterior.t);
          par.pred = puntoAnterior.g + (puntoSiguiente.g - puntoAnterior.g) * fraccion;
          break;
        }
      }
      if (par.pred !== null) break;
    }
  }
}

/* ---------------- ajuste del sesgo (aditivo, con contracción) ---------------- */

export interface Fit {
  n: number;
  /** Sesgo general (monitor − capilar). */
  mu: number;
  zone: Record<Zone, number>;
  arrow: Record<ArrowGroup, number>;
  band: Record<SensorBand, number>;
  /** Dispersión robusta de lo que queda sin explicar (mg/dL). */
  sd: number;
}

const ZONES: Zone[] = ['baja', 'rango', 'alta'];
const ARROWS_G: ArrowGroup[] = ['estable', 'sube', 'baja', 'sin'];
const BANDS: SensorBand[] = ['inicio', 'medio', 'final', 'sin'];

const zeros = <K extends string>(keys: K[]): Record<K, number> => Object.fromEntries(keys.map((clave) => [clave, 0])) as Record<K, number>;

export const biasFor = (ajuste: Fit, contexto: Context): number => ajuste.mu + ajuste.zone[contexto.zone] + ajuste.arrow[contexto.arrow] + ajuste.band[contexto.band];

/**
 * Modelo aditivo: sesgo = general + efecto de la zona + efecto de la flecha + efecto del día de sensor.
 * Cada efecto se «contrae» hacia 0 cuanto menos datos tiene (como si hubiera K pares sin sesgo), así un subgrupo con
 * pocos pares casi no mueve la estimación. Las diferencias extremas se recortan para que un dato mal anotado no la tuerza.
 */
export function fitBias(pairs: Pair[]): Fit {
  const totalPares = pairs.length;
  const fit: Fit = { n: totalPares, mu: 0, zone: zeros(ZONES), arrow: zeros(ARROWS_G), band: zeros(BANDS), sd: 0 };
  if (!totalPares) return fit;
  const diffs = pairs.map((par) => par.diff);
  const mediana = median(diffs);
  const scale = Math.max(5, robustSd(diffs));
  const diferenciasRecortadas = diffs.map((diferencia) => Math.min(mediana + 3 * scale, Math.max(mediana - 3 * scale, diferencia)));
  fit.mu = mediana;
  for (let it = 0; it < 15; it++) {
    const actualizarEfecto = <K extends string>(efectos: Record<K, number>, keys: K[], key: (par: Pair) => K): void => {
      for (const clave of keys) {
        let suma = 0;
        let conteo = 0;
        pairs.forEach((par, indice) => {
          if (key(par) !== clave) return;
          suma += diferenciasRecortadas[indice] - fit.mu - biasOthers(par, efectos);
          conteo++;
        });
        efectos[clave] = conteo ? suma / (conteo + SHRINK_K) : 0;
      }
    };
    // «otros» = suma de los efectos de los demás factores
    const biasOthers = (par: Pair, self: Record<string, number>): number =>
      (self === fit.zone ? 0 : fit.zone[par.zone]) + (self === fit.arrow ? 0 : fit.arrow[par.arrow]) + (self === fit.band ? 0 : fit.band[par.band]);
    actualizarEfecto(fit.zone, ZONES, (par) => par.zone);
    actualizarEfecto(fit.arrow, ARROWS_G, (par) => par.arrow);
    actualizarEfecto(fit.band, BANDS, (par) => par.band);
    fit.mu = mean(pairs.map((par, indice) => diferenciasRecortadas[indice] - fit.zone[par.zone] - fit.arrow[par.arrow] - fit.band[par.band]));
  }
  fit.sd = robustSd(pairs.map((par) => par.diff - biasFor(fit, par)));
  return fit;
}

/* ---------------- validación hacia delante ---------------- */

export interface Backtest {
  /** Pares sobre los que se ha comprobado (cada uno con un modelo ajustado solo con los anteriores). */
  evaluated: number;
  maeRaw: number | null;
  maeCorrected: number | null;
  /** 0,15 = el error medio baja un 15 % con la corrección. */
  improvement: number | null;
}

export function backtest(pairs: Pair[]): Backtest {
  const out: Backtest = { evaluated: 0, maeRaw: null, maeCorrected: null, improvement: null };
  if (pairs.length <= MIN_PAIRS) return out;
  const raw: number[] = [];
  const erroresCorregidos: number[] = [];
  for (let indice = MIN_PAIRS; indice < pairs.length; indice++) {
    const fit = fitBias(pairs.slice(0, indice));
    const par = pairs[indice];
    raw.push(Math.abs(par.diff));
    erroresCorregidos.push(Math.abs(par.diff - biasFor(fit, par)));
  }
  out.evaluated = raw.length;
  out.maeRaw = mean(raw);
  out.maeCorrected = mean(erroresCorregidos);
  out.improvement = out.maeRaw > 0 ? 1 - out.maeCorrected / out.maeRaw : 0;
  return out;
}

/* ---------------- resumen ---------------- */

export interface GroupRow {
  label: string;
  n: number;
  /** Mediana de (monitor − capilar). */
  bias: number | null;
  /** Mitad del intervalo de confianza del 95 % del sesgo. */
  ci: number | null;
  mae: number | null;
  enough: boolean;
}

function rowOf(label: string, pares: Pair[]): GroupRow {
  const cantidad = pares.length;
  if (!cantidad) return { label, n: cantidad, bias: null, ci: null, mae: null, enough: false };
  const diferencias = pares.map((par) => par.diff);
  return {
    label,
    n: cantidad,
    bias: median(diferencias),
    ci: cantidad > 1 ? (1.96 * 1.2533 * robustSd(diferencias)) / Math.sqrt(cantidad) : null,
    mae: mean(diferencias.map(Math.abs)),
    enough: cantidad >= MIN_GROUP,
  };
}

export type Status = 'recopilando' | 'aprendiendo' | 'fiable' | 'sin-mejora';

export interface Calibration {
  pairs: Pair[];
  n: number;
  status: Status;
  fit: Fit;
  test: Backtest;
  overall: GroupRow;
  byZone: GroupRow[];
  byArrow: GroupRow[];
  byBand: GroupRow[];
  /** % de pares con diferencia dentro de ±15 mg/dL (<100) o ±15 % (≥100), criterio habitual de exactitud. */
  within15: number | null;
  /** Capilares < 70: cuántos detectó también el monitor (< 70). */
  hypo: { n: number; detected: number; falseAlarms: number };
  /** Contraste con el modelo predictivo (solo informativo). */
  model: { n: number; maeModelVsCap: number | null; maeMonVsCap: number | null };
}

export function buildCalibration(pairs: Pair[]): Calibration {
  const totalPares = pairs.length;
  const fit = fitBias(pairs);
  const test = backtest(pairs);
  let status: Status;
  if (totalPares < MIN_PAIRS) status = 'recopilando';
  else if (totalPares < MIN_RELIABLE || test.evaluated < MIN_BACKTEST) status = 'aprendiendo';
  else status = (test.improvement ?? 0) >= MIN_IMPROVEMENT ? 'fiable' : 'sin-mejora';

  const within = pairs.filter((par) => Math.abs(par.diff) <= (par.cap < 100 ? 15 : 0.15 * par.cap)).length;
  const lowCap = pairs.filter((par) => par.cap < 70);
  const withPred = pairs.filter((par) => typeof par.pred === 'number');
  return {
    pairs,
    n: totalPares,
    status,
    fit,
    test,
    overall: rowOf('Todos', pairs),
    byZone: ZONES.map((zona) => rowOf(ZONE_LABEL[zona], pairs.filter((par) => par.zone === zona))),
    byArrow: ARROWS_G.map((grupoFlecha) => rowOf(ARROW_LABEL[grupoFlecha], pairs.filter((par) => par.arrow === grupoFlecha))),
    byBand: BANDS.map((banda) => rowOf(BAND_LABEL[banda], pairs.filter((par) => par.band === banda))),
    within15: totalPares ? (within / totalPares) * 100 : null,
    hypo: {
      n: lowCap.length,
      detected: lowCap.filter((par) => par.mon < 70).length,
      falseAlarms: pairs.filter((par) => par.mon < 70 && par.cap >= 70).length,
    },
    model: {
      n: withPred.length,
      maeModelVsCap: withPred.length ? mean(withPred.map((par) => Math.abs((par.pred as number) - par.cap))) : null,
      maeMonVsCap: withPred.length ? mean(withPred.map((par) => Math.abs(par.diff))) : null,
    },
  };
}

/* ---------------- aviso para una lectura concreta ---------------- */

export type HintLevel = 'ok' | 'info' | 'cuidado';
export interface Hint {
  level: HintLevel;
  text: string;
}

/**
 * Aviso para una lectura del MONITOR. Solo existe cuando el aprendizaje está validado (estado «fiable»);
 * antes de eso devuelve null para no inducir a error.
 */
export function hintFor(calibracion: Calibration | null, value: number, arrow: Arrow | null | undefined, date: string, sensors: readonly string[] | undefined): Hint | null {
  if (!calibracion || calibracion.status !== 'fiable' || !Number.isFinite(value) || value <= 0) return null;
  const contexto = contextOf(value, arrow, date, sensors);
  const bias = biasFor(calibracion.fit, contexto);
  const spread = Math.max(8, 1.96 * calibracion.fit.sd);
  const estimacion = Math.round(value - bias);
  const limiteInferior = Math.round(estimacion - spread);
  const limiteSuperior = Math.round(estimacion + spread);
  const sesgoAbsoluto = Math.round(Math.abs(bias));
  if (Math.abs(bias) < MIN_RELEVANT_DIFF) {
    // sin sesgo apreciable: avisar solo si la dispersión habitual cruza el límite de hipoglucemia
    if (value >= 70 && value <= 110 && limiteInferior < 70) {
      return { level: 'cuidado', text: `En condiciones parecidas el capilar puede salir hasta ${limiteInferior} mg/dL. Confirma con capilar.` };
    }
    return { level: 'ok', text: 'En condiciones parecidas, el monitor suele coincidir con el capilar.' };
  }
  const direccion = bias > 0 ? 'de más' : 'de menos';
  const base = `En condiciones parecidas el monitor suele marcar unos ${sesgoAbsoluto} mg/dL ${direccion}. Estimación orientativa: ${estimacion} mg/dL (habitual entre ${limiteInferior} y ${limiteSuperior}).`;
  if (value >= 70 && estimacion - spread < 70 && value <= 130) {
    return { level: 'cuidado', text: `${base} Podría estar más baja de lo que marca: confirma con capilar.` };
  }
  return { level: 'info', text: `${base} Confirma con capilar si vas a decidir una dosis.` };
}
