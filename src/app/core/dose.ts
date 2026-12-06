import { Settings } from './models';
import { round } from './util';

/**
 * Ajuste adicional sobre la dosis base (en unidades, positivo o negativo).
 * Aquí se enchufarán en el futuro los factores de corrección
 * (p. ej. corrección por glucemia alta, ejercicio, etc.).
 */
export interface DoseAdjustment {
  label: string;
  units: number;
}

export interface DoseResult {
  carbsGrams: number;
  rations: number;
  baseUnits: number;
  adjustments: DoseAdjustment[];
  totalUnits: number;
  roundedUnits: number;
  step: number;
}

export interface CalcLine {
  name: string;
  grams: number;
  carbs: number;
}

export interface CalcResult {
  lines: CalcLine[];
  dose: DoseResult;
}

type DoseSettings = Pick<Settings, 'gramsPerRation' | 'unitsPerRation' | 'doseStep'>;

export function computeDose(carbsGrams: number, ajustes: DoseSettings, adjustments: DoseAdjustment[] = []): DoseResult {
  const gramsPerRation = ajustes.gramsPerRation > 0 ? ajustes.gramsPerRation : 10;
  const unitsPerRation = ajustes.unitsPerRation >= 0 ? ajustes.unitsPerRation : 1;
  const step = ajustes.doseStep > 0 ? ajustes.doseStep : 0.5;

  const rations = carbsGrams / gramsPerRation;
  const baseUnits = rations * unitsPerRation;
  const totalUnits = baseUnits + adjustments.reduce((acumulado, ajuste) => acumulado + ajuste.units, 0);
  const roundedUnits = Math.max(0, round(Math.round(totalUnits / step) * step, 2));

  return { carbsGrams, rations, baseUnits, adjustments, totalUnits, roundedUnits, step };
}

/** Regla del 50 (en general, regla de 500 ÷ dosis diaria total): cuántas raciones cubre 1 U. Solo una estimación general. */
export interface RuleOf50 {
  /** Dosis diaria total (rápida + lenta) de Ajustes. */
  ddt: number;
  /** Gramos de hidratos que cubre 1 U (500 ÷ DDT) y raciones por unidad (con los gramos por ración de Ajustes; con 10 g es 50 ÷ DDT). */
  gramsPerUnit: number;
  rationsPerUnit: number;
  unitsPerRation: number;
}

export function ruleOf50(dailyRapid: number | null | undefined, dailyLenta: number | null | undefined, gramsPerRation: number): RuleOf50 | null {
  const dosisDiariaTotal = (Number(dailyRapid) || 0) + (Number(dailyLenta) || 0);
  const gramosPorRacionEfectiva = gramsPerRation > 0 ? gramsPerRation : 10;
  if (!(dosisDiariaTotal > 0)) return null;
  const gramsPerUnit = 500 / dosisDiariaTotal;
  return { ddt: dosisDiariaTotal, gramsPerUnit, rationsPerUnit: gramsPerUnit / gramosPorRacionEfectiva, unitsPerRation: gramosPorRacionEfectiva / gramsPerUnit };
}

export function carbsFor(carbsPer100g: number, grams: number): number {
  return (carbsPer100g * grams) / 100;
}
