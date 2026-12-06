/**
 * Alimentos que se repiten antes de picos de glucemia (hiper o hipo).
 *
 * Cálculo puro. Para cada comida con alimentos y hora se miran las 4 h siguientes (sin pasar de la comida siguiente) y se anota si la
 * glucemia superó UMBRAL_HIPER o bajó de UMBRAL_HIPO. Después, para cada alimento (y grupo de alimentos) se compara cómo salen las comidas que lo
 * llevan frente a las que no. Solo se señala un alimento si se repite lo bastante y la diferencia no se explica por azar:
 * es una pista para revisar con calma, no una causa demostrada.
 */
import { UMBRAL_HIPER, UMBRAL_HIPO } from './evolution';
import { Food, DayRecord } from './models';
import { findFood, horaAMinutos } from './predict';

/** Ventana tras la comida (min) y margen inicial: la subida de la propia comida no se nota antes. */
export const WINDOW_MIN = 240;
export const SKIP_FIRST_MIN = 30;
/** Ventana mínima para poder valorar una comida (min). */
export const MIN_WINDOW = 60;
/** Veces mínimas que debe aparecer un alimento, en cuántos días distintos y con cuántos picos. */
export const MIN_APPEARANCES = 4;
export const MIN_DAYS = 3;
export const MIN_EVENTS = 3;
/** Comidas mínimas «sin ese alimento» para poder comparar. */
export const MIN_OTHERS = 4;
/** Fracción mínima de comidas con pico para señalar un alimento. */
export const MIN_RATE = 0.5;
/** z de la cota inferior de Wilson (≈ 90 % a una cola). */
const Z_WILSON = 1.28;
const MAX_FINDINGS = 6;

export type Outcome = 'hiper' | 'hipo';

export interface Episode {
  date: string;
  /** Minuto en que empieza la comida. */
  t: number;
  meal: string;
  foods: Array<{ key: string; label: string }>;
  groups: string[];
  /** Hubo alguna lectura valorable en la ventana. */
  evaluable: boolean;
  hyper: boolean;
  hypo: boolean;
  /** Se puede atribuir una hiper a la comida (no había ya hiper antes de comer). */
  hyperEligible: boolean;
  /** Se puede atribuir una hipo a la comida (no había hipo antes, ni ejercicio en la ventana). */
  hypoEligible: boolean;
}

export interface FoodFinding {
  outcome: Outcome;
  scope: 'alimento' | 'grupo';
  name: string;
  /** Comidas con ese alimento valoradas, días distintos y cuántas acabaron en pico. */
  n: number;
  days: number;
  events: number;
  rate: number;
  /** Fracción de pico en las demás comidas. */
  others: number;
  text: string;
}

export interface FoodPatterns {
  findings: FoodFinding[];
  /** Comidas con alimentos que se han podido valorar. */
  episodes: number;
  days: number;
  hyper: number;
  hypo: number;
  /** Se usó la serie continua del sensor en algún día. */
  usedSensor: boolean;
}

const norm = (texto: string): string =>
  texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

interface Pt {
  t: number;
  g: number;
}

function readingsOf(dia: DayRecord): { pts: Pt[]; sensor: boolean; activities: Array<[number, number]> } {
  const puntos: Pt[] = [];
  const add = (time: string | null | undefined, valor: number | null | undefined) => {
    const minuto = horaAMinutos(time);
    if (minuto !== null && typeof valor === 'number' && Number.isFinite(valor) && valor > 0) puntos.push({ t: minuto, g: valor });
  };
  for (const comida of dia.meals ?? []) {
    add(comida.before?.time, comida.before?.value);
    add(comida.after?.time, comida.after?.value);
  }
  for (const medicionExtra of dia.extras ?? []) add(medicionExtra.time, medicionExtra.value);
  for (const actividad of dia.activities ?? []) {
    add(actividad.start, actividad.before?.value);
    add(actividad.end, actividad.after?.value);
  }
  const serieSensor = dia.sensor;
  let sensor = false;
  if (Array.isArray(serieSensor)) {
    for (let indice = 0; indice + 1 < serieSensor.length; indice += 2) {
      if (Number.isFinite(serieSensor[indice]) && Number.isFinite(serieSensor[indice + 1]) && serieSensor[indice + 1] > 0) {
        puntos.push({ t: serieSensor[indice], g: serieSensor[indice + 1] });
        sensor = true;
      }
    }
  }
  const activities: Array<[number, number]> = [];
  for (const actividad of dia.activities ?? []) {
    const minutoInicio = horaAMinutos(actividad.start);
    if (minutoInicio === null) continue;
    const minutoFin = horaAMinutos(actividad.end);
    activities.push([minutoInicio, minutoFin !== null && minutoFin >= minutoInicio ? minutoFin : minutoInicio + 60]);
  }
  return { pts: puntos, sensor, activities };
}

/** Una entrada por comida con alimentos y hora. */
export function buildEpisodes(days: DayRecord[], foods: Food[]): { episodes: Episode[]; usedSensor: boolean } {
  const out: Episode[] = [];
  let usedSensor = false;
  for (const day of days) {
    const { pts: puntos, sensor, activities } = readingsOf(day);
    if (sensor) usedSensor = true;
    const starts = (day.meals ?? [])
      .map((comida) => horaAMinutos(comida.foodTime) ?? horaAMinutos(comida.before?.time))
      .filter((minuto): minuto is number => minuto !== null)
      .sort((primero, segundo) => primero - segundo);
    for (const comida of day.meals ?? []) {
      const names = (comida.items ?? []).map((alimento) => (alimento.name ?? '').trim()).filter((nombre) => nombre.length >= 2);
      if (!names.length) continue;
      const minutoInicio = horaAMinutos(comida.foodTime) ?? horaAMinutos(comida.before?.time);
      if (minutoInicio === null) continue;

      const seen = new Set<string>();
      const alimentosComida: Episode['foods'] = [];
      const groups = new Set<string>();
      for (const name of names) {
        const alimentoCatalogo = findFood(name, foods);
        const label = alimentoCatalogo ? alimentoCatalogo.name : name;
        const key = norm(label);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        alimentosComida.push({ key, label });
        if (alimentoCatalogo?.group) groups.add(alimentoCatalogo.group);
      }
      if (!alimentosComida.length) continue;

      // la ventana termina en la comida siguiente (su subida ya no es de esta)
      const next = starts.find((minutoComida) => minutoComida > minutoInicio + 5);
      const end = Math.min(minutoInicio + WINDOW_MIN, next ?? Infinity);
      const inWin = puntos.filter((punto) => punto.t >= minutoInicio + SKIP_FIRST_MIN && punto.t < end);
      const evaluable = end - minutoInicio >= MIN_WINDOW && inWin.length > 0;
      const glucosaPrevia = comida.before?.value;
      const hyperEligible = !(typeof glucosaPrevia === 'number' && glucosaPrevia > UMBRAL_HIPER);
      const withActivity = activities.some(([inicioActividad, finActividad]) => inicioActividad < end && finActividad > minutoInicio - 30);
      const hypoEligible = !(typeof glucosaPrevia === 'number' && glucosaPrevia < UMBRAL_HIPO) && !withActivity;
      out.push({
        date: day.date,
        t: minutoInicio,
        meal: comida.name,
        foods: alimentosComida,
        groups: [...groups],
        evaluable,
        hyper: evaluable && inWin.some((punto) => punto.g > UMBRAL_HIPER),
        hypo: evaluable && inWin.some((punto) => punto.g < UMBRAL_HIPO),
        hyperEligible,
        hypoEligible,
      });
    }
  }
  return { episodes: out, usedSensor };
}

/** Cota inferior de Wilson de una proporción (k de n). */
export function wilsonLower(exitos: number, total: number, valorZ = Z_WILSON): number {
  if (total <= 0) return 0;
  const proporcion = exitos / total;
  const valorZCuadrado = valorZ * valorZ;
  return (proporcion + valorZCuadrado / (2 * total) - valorZ * Math.sqrt((proporcion * (1 - proporcion)) / total + valorZCuadrado / (4 * total * total))) / (1 + valorZCuadrado / total);
}

interface Tally {
  label: string;
  n: number;
  events: number;
  dates: Set<string>;
}

const porcentaje = (fraccion: number): string => `${Math.round(fraccion * 100)} %`;

function analyze(episodes: Episode[], outcome: Outcome, scope: 'alimento' | 'grupo'): FoodFinding[] {
  const eligible = episodes.filter((episodio) => episodio.evaluable && (outcome === 'hiper' ? episodio.hyperEligible : episodio.hypoEligible));
  const huboPico = (episodio: Episode) => (outcome === 'hiper' ? episodio.hyper : episodio.hypo);
  const totalElegibles = eligible.length;
  const totalConPico = eligible.filter(huboPico).length;
  const tally = new Map<string, Tally>();
  for (const episodio of eligible) {
    const items = scope === 'alimento' ? episodio.foods : episodio.groups.map((grupo) => ({ key: norm(grupo), label: grupo }));
    for (const elemento of items) {
      const recuento = tally.get(elemento.key) ?? { label: elemento.label, n: 0, events: 0, dates: new Set<string>() };
      recuento.n++;
      if (huboPico(episodio)) recuento.events++;
      recuento.dates.add(episodio.date);
      tally.set(elemento.key, recuento);
    }
  }
  const out: FoodFinding[] = [];
  for (const [, recuento] of tally) {
    if (recuento.n < MIN_APPEARANCES || recuento.dates.size < MIN_DAYS || recuento.events < MIN_EVENTS) continue;
    if (totalElegibles - recuento.n < MIN_OTHERS) continue;
    const rate = recuento.events / recuento.n;
    const others = (totalConPico - recuento.events) / (totalElegibles - recuento.n);
    if (rate < MIN_RATE || wilsonLower(recuento.events, recuento.n) <= others) continue;
    const descripcionPico = outcome === 'hiper' ? `superó ${UMBRAL_HIPER} mg/dL` : `bajó de ${UMBRAL_HIPO} mg/dL`;
    const encabezado = scope === 'grupo' ? `Grupo «${recuento.label}»` : `«${recuento.label}»`;
    out.push({
      outcome,
      scope,
      name: recuento.label,
      n: recuento.n,
      days: recuento.dates.size,
      events: recuento.events,
      rate,
      others,
      text:
        `${encabezado} está en ${recuento.n} comidas de ${recuento.dates.size} días y en ${recuento.events} de ellas (${porcentaje(rate)}) la glucemia ${descripcionPico} en las 4 h siguientes, ` +
        `frente al ${porcentaje(others)} de las demás comidas. ` +
        (outcome === 'hiper'
          ? 'Puede influir la cantidad, con qué se combina o la dosis: conviene revisarlo con el equipo médico.'
          : 'Puede influir la cantidad o la dosis: conviene revisarlo con el equipo médico y tener a mano hidratos rápidos.'),
    });
  }
  // los más claros primero (cota inferior de la proporción)
  return out.sort((primero, segundo) => wilsonLower(segundo.events, segundo.n) - wilsonLower(primero.events, primero.n) || segundo.n - primero.n);
}

export function foodPatterns(days: DayRecord[], foods: Food[]): FoodPatterns {
  const { episodes, usedSensor } = buildEpisodes(days, foods);
  const episodiosValorados = episodes.filter((episodio) => episodio.evaluable);
  const food = [...analyze(episodes, 'hipo', 'alimento'), ...analyze(episodes, 'hiper', 'alimento')];
  // de los grupos, como mucho dos (los alimentos concretos son más útiles)
  const groups = [...analyze(episodes, 'hipo', 'grupo'), ...analyze(episodes, 'hiper', 'grupo')]
    // si un único alimento ya explica el grupo (mismas comidas y picos), no se repite
    .filter((hallazgoGrupo) => !food.some((hallazgoAlimento) => hallazgoAlimento.outcome === hallazgoGrupo.outcome && hallazgoAlimento.n === hallazgoGrupo.n && hallazgoAlimento.events === hallazgoGrupo.events))
    .slice(0, 2);
  const findings = [...food.slice(0, MAX_FINDINGS), ...groups];
  return {
    findings,
    episodes: episodiosValorados.length,
    days: new Set(episodiosValorados.map((episodio) => episodio.date)).size,
    hyper: episodiosValorados.filter((episodio) => episodio.hyper).length,
    hypo: episodiosValorados.filter((episodio) => episodio.hypo).length,
    usedSensor,
  };
}
