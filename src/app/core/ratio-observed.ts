/**
 * Relación unidades/ración que se ha puesto de verdad, a partir de lo anotado.
 *
 * Cálculo puro y solo informativo: no cambia ningún ajuste ni dosis. Para cada comida de insulina rápida con unidades y raciones de
 * hidratos anotadas se divide unidades ÷ raciones; después se toma la mediana por comida (desayuno, comida…), que no se deja arrastrar
 * por un día raro. Se descartan las comidas con glucemia previa por encima de 180 mg/dL, porque en ellas la dosis puede incluir una
 * corrección y la relación saldría inflada.
 */
import { median } from './calibration';
import { DayRecord, Food, InjectionDef } from './models';
import { mealRations } from './predict';
import { quantile } from './predictor-eval';

export const OBS_DAYS = 30;
/** Comidas mínimas para fiarse de la mediana de una comida. */
export const OBS_MIN = 5;
/** Glucemia previa a partir de la cual la dosis puede llevar corrección y se descarta la comida. */
export const OBS_MAX_PRE = 180;

export interface ObservedRatio {
  id: string;
  name: string;
  /** Comidas usadas. */
  n: number;
  /** Mediana de unidades por ración y su inverso (raciones que cubre 1 U). */
  unitsPerRation: number;
  rationsPerUnit: number;
  /** Mitad central de los días (cuartiles). */
  p25: number;
  p75: number;
  enough: boolean;
}

export interface ObservedSummary {
  meals: ObservedRatio[];
  /** Todas las comidas juntas: unidades totales ÷ raciones totales. */
  global: { n: number; unitsPerRation: number; rationsPerUnit: number } | null;
  /** Comidas con unidades y raciones anotadas que se descartaron por glucemia previa alta. */
  excludedHigh: number;
}

export function observedRatios(days: DayRecord[], from: string, to: string, foods: Food[], injections: InjectionDef[]): ObservedSummary {
  const byId = new Map<string, { name: string; ratios: number[] }>();
  let units = 0;
  let rations = 0;
  let cantidadComidas = 0;
  let excludedHigh = 0;
  for (const dia of days) {
    if (dia.date < from || dia.date > to) continue;
    for (const comida of dia.meals ?? []) {
      if (comida.kind !== 'rapida') continue;
      const unidades = comida.before?.units;
      if (typeof unidades !== 'number' || !Number.isFinite(unidades) || unidades <= 0) continue;
      const raciones = mealRations(comida, foods);
      if (!(raciones > 0)) continue;
      const glucosaPrevia = comida.before?.value;
      if (typeof glucosaPrevia === 'number' && glucosaPrevia > OBS_MAX_PRE) {
        excludedHigh++;
        continue;
      }
      const grupoComida = byId.get(comida.injectionId) ?? { name: comida.name, ratios: [] };
      grupoComida.ratios.push(unidades / raciones);
      byId.set(comida.injectionId, grupoComida);
      units += unidades;
      rations += raciones;
      cantidadComidas++;
    }
  }
  const order = (id: string): number => {
    const posicion = injections.findIndex((inyeccion) => inyeccion.id === id);
    return posicion < 0 ? 1e6 : posicion;
  };
  const meals: ObservedRatio[] = [...byId.entries()]
    .sort((primero, segundo) => order(primero[0]) - order(segundo[0]))
    .map(([id, grupoComida]) => {
      const ordenadas = [...grupoComida.ratios].sort((primero, segundo) => primero - segundo);
      const mediana = median(ordenadas);
      return {
        id,
        name: injections.find((inyeccion) => inyeccion.id === id)?.name ?? grupoComida.name,
        n: ordenadas.length,
        unitsPerRation: mediana,
        rationsPerUnit: mediana > 0 ? 1 / mediana : 0,
        p25: quantile(ordenadas, 0.25),
        p75: quantile(ordenadas, 0.75),
        enough: ordenadas.length >= OBS_MIN,
      };
    });
  return {
    meals,
    global: cantidadComidas && rations > 0 ? { n: cantidadComidas, unitsPerRation: units / rations, rationsPerUnit: rations / units } : null,
    excludedHigh,
  };
}
