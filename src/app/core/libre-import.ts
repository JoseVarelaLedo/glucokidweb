/**
 * Serie continua del sensor (CSV del monitor) → `DayRecord.sensor`.
 * Cálculo puro. Solo se usa el historial automático; los escaneos, las tiras y los demás registros del archivo no se importan.
 */
import { GLU_MAX, GLU_MIN, LibreParse } from './libre-csv';

export const MAX_POINTS_PER_DAY = 1440;

/** Historial agrupado por día en el formato `[minuto, mg/dL, …]`. Se descartan los días posteriores a `today` (reloj mal puesto). */
export function seriesByDay(parse: LibreParse, today: string): Map<string, number[]> {
  const byDay = new Map<string, Map<number, number>>();
  for (const punto of parse.history) {
    if (punto.date > today) continue;
    let valoresPorMinuto = byDay.get(punto.date);
    if (!valoresPorMinuto) byDay.set(punto.date, (valoresPorMinuto = new Map()));
    valoresPorMinuto.set(punto.min, punto.value);
  }
  const out = new Map<string, number[]>();
  for (const [dia, valoresPorMinuto] of [...byDay].sort((primero, segundo) => primero[0].localeCompare(segundo[0]))) out.set(dia, flatten(valoresPorMinuto));
  return out;
}

function flatten(valoresPorMinuto: Map<number, number>): number[] {
  const out: number[] = [];
  for (const minuto of [...valoresPorMinuto.keys()].sort((primero, segundo) => primero - segundo).slice(0, MAX_POINTS_PER_DAY)) out.push(minuto, valoresPorMinuto.get(minuto) as number);
  return out;
}

/** Lee una serie guardada ignorando lo que no sea un par de números válido. */
function toMap(serie: readonly number[] | undefined): Map<number, number> {
  const mapa = new Map<number, number>();
  if (!Array.isArray(serie)) return mapa;
  for (let indice = 0; indice + 1 < serie.length; indice += 2) {
    const minuto = serie[indice];
    const glucosa = serie[indice + 1];
    if (Number.isFinite(minuto) && Number.isFinite(glucosa) && minuto >= 0 && minuto < 1440 && glucosa >= GLU_MIN && glucosa <= GLU_MAX) mapa.set(minuto, glucosa);
  }
  return mapa;
}

export interface Merge {
  merged: number[];
  /** Lecturas que no estaban. */
  added: number;
  /** Lecturas de la misma hora con otro valor (se sustituyen por las del archivo). */
  changed: number;
}

/** Une lo ya guardado con lo que llega. Importar dos veces el mismo archivo no cambia nada. */
export function mergeSeries(existing: readonly number[] | undefined, incoming: readonly number[]): Merge {
  const mapaExistente = toMap(existing);
  let added = 0;
  let changed = 0;
  const mapaEntrante = toMap(incoming);
  for (const [minuto, glucosa] of mapaEntrante) {
    const old = mapaExistente.get(minuto);
    if (old === undefined) added++;
    else if (old !== glucosa) changed++;
    mapaExistente.set(minuto, glucosa);
  }
  return { merged: flatten(mapaExistente), added, changed };
}

export interface SeriesStats {
  n: number;
  mean: number | null;
  min: number | null;
  max: number | null;
  /** % de lecturas entre 70 y 180 mg/dL. */
  inRange: number | null;
  /** % por debajo de 70. */
  low: number | null;
  /** % por encima de 180. */
  high: number | null;
}

export function seriesStats(serie: readonly number[] | undefined, limiteBajo = 70, high = 180): SeriesStats {
  const glucosas = [...toMap(serie).values()];
  if (!glucosas.length) return { n: 0, mean: null, min: null, max: null, inRange: null, low: null, high: null };
  const porcentaje = (cantidad: number) => (cantidad / glucosas.length) * 100;
  return {
    n: glucosas.length,
    mean: glucosas.reduce((acumulado, glucosa) => acumulado + glucosa, 0) / glucosas.length,
    min: Math.min(...glucosas),
    max: Math.max(...glucosas),
    inRange: porcentaje(glucosas.filter((glucosa) => glucosa >= limiteBajo && glucosa <= high).length),
    low: porcentaje(glucosas.filter((glucosa) => glucosa < limiteBajo).length),
    high: porcentaje(glucosas.filter((glucosa) => glucosa > high).length),
  };
}

/** Puntos listos para dibujar, ordenados. */
export function seriesPoints(serie: readonly number[] | undefined): Array<{ t: number; g: number }> {
  return [...toMap(serie)].sort((primero, segundo) => primero[0] - segundo[0]).map(([minuto, glucosa]) => ({ t: minuto, g: glucosa }));
}
