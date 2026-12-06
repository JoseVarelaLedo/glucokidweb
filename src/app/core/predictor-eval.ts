/**
 * Medir la previsión y dibujar su incertidumbre.
 *
 * Cálculo puro (sin Angular). Para cada comida con curva prevista se compara lo previsto con lo que de verdad midió el sensor
 * (o, si ese día no hay serie, las mediciones manuales) a los 30, 60… 300 minutos. Es solo OBSERVACIÓN: no cambia ningún cálculo
 * del modelo ni de la calculadora de dosis.
 *
 * Importante: la previsión de cada día se recalcula con los ajustes de ahora y con lo que de verdad se anotó (hidratos y dosis,
 * incluidas las correcciones posteriores). Mide, por tanto, cuánto se parece el modelo a la realidad cuando los datos están bien
 * anotados, no lo que aún no se sabía al empezar la comida.
 */
import { median, sensorAt } from './calibration';
import { DayRecord, Food, Settings } from './models';
import { Episode, analyzeDay, predictedAt } from './predict';
import { addDays } from './util';

/** Instantes (min desde la comida) en los que se compara. */
export const GRID = [30, 60, 90, 120, 150, 180, 210, 240, 270, 300];
/** Horizontes que se muestran en las tablas. */
export const HORIZONS = [60, 120, 180];
/** Mínimo de comidas para fiarse de una celda de la tabla. */
export const MIN_CELL = 6;
/** Margen (mg/dL) para contar un acierto «cercano». */
export const TOLERANCIA_CERCANA_MGDL = 30;
/** Residuos mínimos por instante para dibujar la banda. */
export const MIN_BAND_N = 20;
/** Cuantiles de la banda: el 80 % central de los casos. */
export const BAND_LO = 0.1;
export const BAND_HI = 0.9;
/** Anchura (mg/dL) de la banda a las 2 h a partir de la cual la previsión se considera poco informativa. */
export const BAND_WIDE = 120;
/** Como mucho, los residuos más recientes que se usan para la banda de cada instante. */
const BAND_KEEP = 400;
const PLAUS_MIN = 20;
const PLAUS_MAX = 400;
const MAX_GAP = 10;

export type TruthSrc = 'sensor' | 'manual';

export interface EvalRecord {
  date: string;
  mealId: string;
  meal: string;
  /** Minuto del día en que empieza la comida. */
  t0: number;
  minutes: number;
  pred: number;
  truth: number;
  /** Lo que daría «la glucemia no cambia» (valor al empezar). */
  naive: number;
  src: TruthSrc;
  confidence: Episode['confidence'];
}

interface Pt {
  t: number;
  g: number;
}

function seriesOf(day: DayRecord | undefined, offset: number): Pt[] {
  const datosSensor = day?.sensor;
  const out: Pt[] = [];
  if (!Array.isArray(datosSensor)) return out;
  for (let indice = 0; indice + 1 < datosSensor.length; indice += 2) {
    if (Number.isFinite(datosSensor[indice]) && Number.isFinite(datosSensor[indice + 1]) && datosSensor[indice + 1] > 0) out.push({ t: datosSensor[indice] + offset, g: datosSensor[indice + 1] });
  }
  return out;
}

/** Una fila por comida con curva y por instante comparable. */
export function collectRecords(days: DayRecord[], ajustes: Settings, foods: Food[]): EvalRecord[] {
  const byDate = new Map(days.map((dia) => [dia.date, dia]));
  const out: EvalRecord[] = [];
  for (const day of days) {
    const analisis = analyzeDay(day, ajustes, foods);
    if (!analisis.ready) continue;
    // la serie de la noche siguiente permite valorar la cena
    const series = [...seriesOf(day, 0), ...seriesOf(byDate.get(addDays(day.date, 1)), 1440)].sort((primero, segundo) => primero.t - segundo.t);
    for (const episodio of analisis.episodes) {
      if (episodio.points.length < 2 || episodio.confidence === 'baja') continue;
      const last = episodio.points[episodio.points.length - 1].t;
      for (const incrementoMinutos of GRID) {
        const instante = episodio.t0 + incrementoMinutos;
        if (instante > last) break;
        const pred = predictedAt(episodio, instante);
        if (pred === null) continue;
        let truth: number | null = null;
        let origenVerdad: TruthSrc = 'sensor';
        const valorSensor = sensorAt(series, instante);
        if (valorSensor) truth = valorSensor.v;
        else {
          let best: { d: number; g: number } | null = null;
          for (const medicion of analisis.measured) {
            const distancia = Math.abs(medicion.t - instante);
            // el propio valor de partida no cuenta como «verdad» posterior
            if (distancia <= MAX_GAP && medicion.t > episodio.t0 + 5 && (!best || distancia < best.d)) best = { d: distancia, g: medicion.g };
          }
          if (best) {
            truth = best.g;
            origenVerdad = 'manual';
          }
        }
        if (truth === null) continue;
        out.push({ date: day.date, mealId: episodio.mealId, meal: episodio.name, t0: episodio.t0, minutes: incrementoMinutos, pred, truth, naive: episodio.g0, src: origenVerdad, confidence: episodio.confidence });
      }
    }
  }
  return out;
}

/* ---------------- métricas ---------------- */

export interface Metric {
  n: number;
  /** Error absoluto medio de la previsión (mg/dL). */
  mae: number;
  /** Media de (real − previsto): positivo = la glucemia real queda por encima de lo previsto. */
  bias: number;
  /** Fracción de casos a menos de TOLERANCIA_CERCANA_MGDL mg/dL de lo real. */
  near: number;
  /** Error absoluto medio de «la glucemia no cambia». */
  naiveMae: number;
  /** 1 − mae/naiveMae: >0 mejora a «no cambia»; null si no se puede calcular. */
  skill: number | null;
  /** n suficiente para fiarse. */
  enough: boolean;
}

const mean = (valores: number[]): number => valores.reduce((acumulado, elemento) => acumulado + elemento, 0) / valores.length;

export function metric(registros: EvalRecord[]): Metric | null {
  if (!registros.length) return null;
  const errores = registros.map((registro) => registro.truth - registro.pred);
  const errorAbsolutoMedio = mean(errores.map(Math.abs));
  const naiveMae = mean(registros.map((registro) => Math.abs(registro.truth - registro.naive)));
  return {
    n: registros.length,
    mae: errorAbsolutoMedio,
    bias: mean(errores),
    near: errores.filter((error) => Math.abs(error) <= TOLERANCIA_CERCANA_MGDL).length / registros.length,
    naiveMae,
    skill: naiveMae > 0 ? 1 - errorAbsolutoMedio / naiveMae : null,
    enough: registros.length >= MIN_CELL,
  };
}

export interface Group {
  label: string;
  /** Comidas distintas en el grupo. */
  meals: number;
  cells: Array<Metric | null>;
}

export const PARTS: Array<{ label: string; from: number; to: number }> = [
  { label: 'Mañana (hasta las 11:00)', from: 0, to: 660 },
  { label: 'Mediodía (11:00–16:00)', from: 660, to: 960 },
  { label: 'Tarde (16:00–20:00)', from: 960, to: 1200 },
  { label: 'Noche (desde las 20:00)', from: 1200, to: 1e9 },
];

export interface Evaluation {
  /** Comidas distintas valoradas, días y comparaciones. */
  meals: number;
  days: number;
  records: number;
  /** Fracción de comparaciones hechas con la serie del sensor. */
  sensorShare: number;
  horizons: Array<{ minutes: number; m: Metric | null }>;
  byMeal: Group[];
  byPart: Group[];
  notes: string[];
}

const mealsOf = (registros: EvalRecord[]): number => new Set(registros.map((registro) => registro.date + '|' + registro.mealId)).size;

function group(label: string, registros: EvalRecord[]): Group {
  return { label, meals: mealsOf(registros), cells: HORIZONS.map((horizonte) => metric(registros.filter((registro) => registro.minutes === horizonte))) };
}

export function evaluate(records: EvalRecord[]): Evaluation {
  const registrosFiables = records.filter((registro) => registro.confidence !== 'baja');
  const horizons = HORIZONS.map((horizonte) => ({ minutes: horizonte, m: metric(registrosFiables.filter((registro) => registro.minutes === horizonte)) }));
  const names = [...new Set(registrosFiables.map((registro) => registro.meal))].sort((primero, segundo) => {
    const minutoMedioPrimero = median(registrosFiables.filter((registro) => registro.meal === primero).map((registro) => registro.t0));
    const minutoMedioSegundo = median(registrosFiables.filter((registro) => registro.meal === segundo).map((registro) => registro.t0));
    return minutoMedioPrimero - minutoMedioSegundo;
  });
  const byMeal = names.map((nombre) => group(nombre, registrosFiables.filter((registro) => registro.meal === nombre)));
  const byPart = PARTS.map((parte) => group(parte.label, registrosFiables.filter((registro) => registro.t0 >= parte.from && registro.t0 < parte.to))).filter((grupo) => grupo.meals > 0);

  const notes: string[] = [];
  const horizonteDosHoras = horizons.find((horizonte) => horizonte.minutes === 120)?.m ?? null;
  if (!horizonteDosHoras || !horizonteDosHoras.enough) {
    notes.push(`Todavía hay pocos datos para valorar la previsión a las 2 h (${horizonteDosHoras ? horizonteDosHoras.n : 0} comparaciones; hacen falta al menos ${MIN_CELL}). Importa el CSV del sensor y sigue anotando comidas con dosis.`);
  } else {
    const direccion = Math.abs(horizonteDosHoras.bias) < 10 ? null : horizonteDosHoras.bias > 0 ? 'por encima' : 'por debajo';
    notes.push(
      `A las 2 h de la comida la previsión se desvía de media ${Math.round(horizonteDosHoras.mae)} mg/dL (${Math.round(horizonteDosHoras.near * 100)} % de los casos a menos de ${TOLERANCIA_CERCANA_MGDL} mg/dL).` +
        (direccion ? ` De media, lo real queda ${Math.round(Math.abs(horizonteDosHoras.bias))} mg/dL ${direccion} de lo previsto.` : ''),
    );
    if (horizonteDosHoras.skill !== null) {
      notes.push(
        horizonteDosHoras.skill > 0.1
          ? `Mejora a «la glucemia sigue igual» en un ${Math.round(horizonteDosHoras.skill * 100)} %.`
          : 'A las 2 h no mejora de forma clara a suponer que la glucemia sigue igual: tómala solo como orientación.',
      );
    }
  }
  const worst = [...byMeal].filter((grupo) => grupo.cells[1]?.enough).sort((primero, segundo) => (segundo.cells[1]?.mae ?? 0) - (primero.cells[1]?.mae ?? 0))[0];
  if (worst && byMeal.filter((grupo) => grupo.cells[1]?.enough).length > 1) {
    notes.push(`La comida con más desviación a las 2 h es «${worst.label}» (${Math.round(worst.cells[1]?.mae ?? 0)} mg/dL de media).`);
  }
  return {
    meals: mealsOf(registrosFiables),
    days: new Set(registrosFiables.map((registro) => registro.date)).size,
    records: registrosFiables.length,
    sensorShare: registrosFiables.length ? registrosFiables.filter((registro) => registro.src === 'sensor').length / registrosFiables.length : 0,
    horizons,
    byMeal,
    byPart,
    notes,
  };
}

/* ---------------- bandas de incertidumbre ---------------- */

/** Cuantil con interpolación lineal de una lista ordenada. */
export function quantile(sorted: number[], cuantil: number): number {
  if (!sorted.length) return NaN;
  const posicion = (sorted.length - 1) * cuantil;
  const indiceInferior = Math.floor(posicion);
  const indiceSuperior = Math.ceil(posicion);
  return sorted[indiceInferior] + (sorted[indiceSuperior] - sorted[indiceInferior]) * (posicion - indiceInferior);
}

export interface BandModel {
  minutes: number[];
  /** Cuantiles de (real − previsto) por instante; NaN si no hay datos suficientes. */
  lo: number[];
  mid: number[];
  hi: number[];
  n: number[];
  /** Hay datos suficientes a las 2 h para dibujar bandas. */
  ready: boolean;
  /** Comparaciones que hay a las 2 h y las que hacen falta. */
  have: number;
  needed: number;
  /** Anchura de la banda a las 2 h (mg/dL). */
  width120: number | null;
  /** La banda es tan ancha que la previsión informa poco. */
  wide: boolean;
  /** Cuántas veces cayó lo real dentro de la banda calculada solo con días anteriores (objetivo ≈ 80 %). */
  coverage: { n: number; rate: number } | null;
}

export function buildBands(records: EvalRecord[]): BandModel {
  const registrosFiables = records.filter((registro) => registro.confidence !== 'baja');
  const cuantilesBajos: number[] = [];
  const cuantilesMedianos: number[] = [];
  const cuantilesAltos: number[] = [];
  const cantidades: number[] = [];
  let hits = 0;
  let tested = 0;
  for (const incrementoMinutos of GRID) {
    const at = registrosFiables.filter((registro) => registro.minutes === incrementoMinutos).sort((primero, segundo) => primero.date.localeCompare(segundo.date));
    const residuos = at.map((registro) => registro.truth - registro.pred).sort((primero, segundo) => primero - segundo);
    cantidades.push(at.length);
    if (at.length >= MIN_BAND_N) {
      cuantilesBajos.push(quantile(residuos, BAND_LO));
      cuantilesMedianos.push(quantile(residuos, 0.5));
      cuantilesAltos.push(quantile(residuos, BAND_HI));
    } else {
      cuantilesBajos.push(NaN);
      cuantilesMedianos.push(NaN);
      cuantilesAltos.push(NaN);
    }
    // validación hacia delante: la banda de cada día se calcula solo con días anteriores
    const prior: number[] = []; // ordenado
    const priorOrder: number[] = []; // en orden de llegada, para olvidar lo más antiguo
    let indiceInicio = 0;
    while (indiceInicio < at.length) {
      let indiceFin = indiceInicio;
      while (indiceFin < at.length && at[indiceFin].date === at[indiceInicio].date) indiceFin++;
      if (prior.length >= MIN_BAND_N) {
        const limiteInferior = quantile(prior, BAND_LO);
        const limiteSuperior = quantile(prior, BAND_HI);
        for (let indiceRegistro = indiceInicio; indiceRegistro < indiceFin; indiceRegistro++) {
          const residuo = at[indiceRegistro].truth - at[indiceRegistro].pred;
          tested++;
          if (residuo >= limiteInferior && residuo <= limiteSuperior) hits++;
        }
      }
      for (let indiceRegistro = indiceInicio; indiceRegistro < indiceFin; indiceRegistro++) {
        const residuo = at[indiceRegistro].truth - at[indiceRegistro].pred;
        priorOrder.push(residuo);
        let izquierda = 0;
        let derecha = prior.length;
        while (izquierda < derecha) {
          const medio = (izquierda + derecha) >> 1;
          if (prior[medio] < residuo) izquierda = medio + 1;
          else derecha = medio;
        }
        prior.splice(izquierda, 0, residuo);
        if (priorOrder.length > BAND_KEEP) {
          const old = priorOrder.shift() as number;
          let bajo = 0;
          let alto = prior.length;
          while (bajo < alto) {
            const medio = (bajo + alto) >> 1;
            if (prior[medio] < old) bajo = medio + 1;
            else alto = medio;
          }
          prior.splice(bajo, 1);
        }
      }
      indiceInicio = indiceFin;
    }
  }
  const i120 = GRID.indexOf(120);
  const ready = Number.isFinite(cuantilesBajos[i120]);
  const width120 = ready ? cuantilesAltos[i120] - cuantilesBajos[i120] : null;
  return {
    minutes: [...GRID],
    lo: cuantilesBajos,
    mid: cuantilesMedianos,
    hi: cuantilesAltos,
    n: cantidades,
    ready,
    have: cantidades[i120],
    needed: MIN_BAND_N,
    width120,
    wide: width120 !== null && width120 > BAND_WIDE,
    coverage: tested >= 30 ? { n: tested, rate: hits / tested } : null,
  };
}

export interface BandPoint {
  t: number;
  lo: number;
  hi: number;
}

const clamp = (valor: number): number => Math.max(PLAUS_MIN, Math.min(PLAUS_MAX, valor));

/** Banda de un episodio: la curva prevista desplazada por los cuantiles de error de cada instante. null si no hay banda fiable. */
export function bandFor(model: BandModel | null, episodio: Episode): BandPoint[] | null {
  if (!model || !model.ready || episodio.points.length < 2 || episodio.confidence === 'baja') return null;
  const last = episodio.points[episodio.points.length - 1].t;
  const out: BandPoint[] = [{ t: episodio.t0, lo: episodio.g0, hi: episodio.g0 }];
  for (let indice = 0; indice < GRID.length; indice++) {
    if (!Number.isFinite(model.lo[indice])) break; // solo tramos contiguos con datos suficientes
    const instante = episodio.t0 + GRID[indice];
    if (instante > last) break;
    const valorPrevisto = predictedAt(episodio, instante);
    if (valorPrevisto === null) break;
    out.push({ t: instante, lo: clamp(valorPrevisto + model.lo[indice]), hi: clamp(valorPrevisto + model.hi[indice]) });
  }
  return out.length >= 3 ? out : null;
}
