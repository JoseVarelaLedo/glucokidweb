/**
 * Modelo predictivo de glucemia — SOLO INFORMATIVO.
 *
 * Idea: partiendo de la glucemia medida antes de comer (el "ancla"), la evolución esperable es
 *
 *     G(t) = G0 + [E(t) − E(t0)] + inercia(t)
 *
 * donde E(t) es el efecto acumulado, en mg/dL, de las comidas y de la insulina rápida:
 *
 *     E(t) = Σ hidratos · (mg/dL por gramo) · absorbido(t − t_comida)
 *          − Σ unidades · FS · actuado(t − t_dosis)
 *
 *  - FS (factor de sensibilidad): mg/dL que baja 1 U de rápida.
 *  - mg/dL por gramo de hidratos = FS / (gramos de hidratos que cubre 1 U).
 *  - "actuado": curva exponencial de insulina (modelo de OpenAPS/Loop) con duración y pico configurables.
 *  - "absorbido": curva parabólica de absorción de hidratos (más lenta si la comida lleva grasas/proteínas).
 *  - La insulina lenta se considera estable (la basal mantiene la glucemia sin comida).
 *  - El ejercicio se incorpora solo si se ha APRENDIDO de las curvas reales del niño (ver `exercise-fit.ts`); mientras no haya suficientes
 *    observaciones se avisa de que el modelo no lo incluye. El estrés, la enfermedad, etc. NO están modelados.
 *
 * No es un dispositivo médico ni sustituye a la pauta del equipo de endocrinología.
 */
import { signal } from '@angular/core';
import { FOOD_GROUPS, makeDefaultModel } from './defaults';
import { classify } from './glucose';
import { KALMAN, iniciarKalman, predecirKalman, desviacionKalman, corregirKalman } from './kalman';
import { Arrow, DayRecord, Food, FoodEntry, Meal, PredictModel, Reading, Settings } from './models';

/* ------------------------------------------------------------------ */
/* Utilidades                                                           */
/* ------------------------------------------------------------------ */

/** "HH:mm" → minutos desde las 00:00 (null si está vacío o mal formado). */
export function horaAMinutos(horaTexto: string | null | undefined): number | null {
  if (!horaTexto) return null;
  const coincidencia = /^(\d{1,2}):(\d{2})$/.exec(horaTexto);
  if (!coincidencia) return null;
  const horas = Number(coincidencia[1]);
  const minutos = Number(coincidencia[2]);
  if (horas > 23 || minutos > 59) return null;
  return horas * 60 + minutos;
}

export function formatearHora(min: number): string {
  const minutosRedondeados = Math.round(min);
  return `${String(Math.floor(minutosRedondeados / 60) % 24).padStart(2, '0')}:${String(minutosRedondeados % 60).padStart(2, '0')}`;
}

const normalizarTexto = (texto: string): string =>
  texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** "40 g", "1,5 kg", "200 ml", "1/2 l" → gramos (los líquidos se asimilan a 1 g/ml). null si no se entiende. */
export function parseGrams(cantidadTexto: string | null | undefined): number | null {
  if (!cantidadTexto) return null;
  const coincidencia = /(\d+(?:[.,]\d+)?)\s*(kg|gramos?|gr|g|ml|cl|l|litros?)\b/i.exec(cantidadTexto.trim());
  if (!coincidencia) return null;
  const valor = Number(coincidencia[1].replace(',', '.'));
  if (!Number.isFinite(valor)) return null;
  const unidad = coincidencia[2].toLowerCase();
  if (unidad === 'kg') return valor * 1000;
  if (unidad.startsWith('l')) return valor * 1000;
  if (unidad === 'cl') return valor * 10;
  return valor; // g, gr, gramos, ml
}

export function findFood(name: string, foods: Food[]): Food | null {
  const nombreNormalizado = normalizarTexto(name);
  if (nombreNormalizado.length < 3) return null;
  const exact = foods.find((alimento) => normalizarTexto(alimento.name) === nombreNormalizado);
  if (exact) return exact;
  // coincidencia parcial: "pasta" ↔ "pasta cocida" (se elige la más larga para ser lo más específico)
  const cands = foods.filter((alimento) => {
    const nombreAlimento = normalizarTexto(alimento.name);
    return nombreAlimento.length >= 3 && (nombreAlimento.includes(nombreNormalizado) || nombreNormalizado.includes(nombreAlimento));
  });
  cands.sort((primero, segundo) => normalizarTexto(segundo.name).length - normalizarTexto(primero.name).length);
  return cands[0] ?? null;
}

// Por nombre y no por posición: así se pueden añadir o reordenar grupos sin romper la detección de grasas.
const FAT_GROUP: string = FOOD_GROUPS.find((grupo) => grupo.startsWith('Proteínas y grasas')) ?? '';

/**
 * Alimento del catálogo sin hidratos (0 g por 100 g, como el brócoli, el pollo o el aceite): sus raciones no aportan hidratos
 * y no cuentan en ninguna suma. Un alimento que no está en el catálogo se cuenta tal cual lo anotado (no se puede saber).
 */
export function isCarbFree(name: string | null | undefined, foods: Food[]): boolean {
  const alimento = findFood(name ?? '', foods);
  return !!alimento && alimento.carbsPer100g <= 0;
}

/**
 * ¿Este alimento, tal como está anotado, aporta hidratos? No si el catálogo dice que no los tiene o si se anotó con 0 raciones. Sin raciones anotadas
 * manda el catálogo, y si tampoco está en él, no constan hidratos.
 */
export function tieneHidratosAnotados(alimentoAnotado: FoodEntry, foods: Food[]): boolean {
  const alimento = findFood(alimentoAnotado.name ?? '', foods);
  if (alimento && alimento.carbsPer100g <= 0) return false;
  if (typeof alimentoAnotado.rations === 'number' && Number.isFinite(alimentoAnotado.rations)) return alimentoAnotado.rations > 0;
  return !!alimento;
}

/**
 * Raciones de HIDRATOS previstas en un plan de comida (Ajustes): harinas + fruta. Las verduras no cuentan, igual que los alimentos sin hidratos
 * no cuentan en las raciones anotadas; si se sumaran, la comparación «anotadas frente a previstas» echaría en falta raciones que no son de hidratos.
 */
export function planCarbs(plan: { harinas?: number | null; fruta?: number | null } | null | undefined): number {
  return (Number(plan?.harinas) || 0) + (Number(plan?.fruta) || 0);
}

/** Raciones de hidratos de una comida: las anotadas, sin las de alimentos sin hidratos. */
export function mealRations(meal: Meal, foods: Food[]): number {
  let totalRaciones = 0;
  for (const it of meal.items ?? []) {
    if (typeof it.rations === 'number' && Number.isFinite(it.rations) && !isCarbFree(it.name, foods)) totalRaciones += it.rations;
  }
  return totalRaciones;
}

export interface MealCarbs {
  grams: number; // hidratos estimados
  /** Raciones anotadas directamente en los alimentos (las que llevan raciones, no las antiguas en gramos). */
  rations: number;
  unknown: string[]; // alimentos de los que no se pudo estimar nada
  hasFat: boolean; // lleva proteínas/grasas (absorción más lenta)
  matched: number;
}

/**
 * Hidratos de una comida. Si el alimento lleva RACIONES, se usan directamente (raciones × g de hidratos por ración:
 * no hace falta que el alimento esté en el catálogo). Los registros antiguos, con cantidad en texto («200 g»),
 * se siguen estimando con el catálogo de alimentos.
 */
export function mealCarbs(meal: Meal, foods: Food[], gramosPorRacion = 10): MealCarbs {
  let grams = 0;
  let rations = 0;
  let matched = 0;
  let hasFat = false;
  const unknown: string[] = [];
  for (const it of meal.items) {
    const name = it.name?.trim();
    if (!name) continue;
    const alimento = findFood(name, foods);
    if (alimento?.group === FAT_GROUP) hasFat = true;
    // sin hidratos en el catálogo: no suma nada, ni siquiera con raciones anotadas
    if (alimento && alimento.carbsPer100g <= 0) continue;
    if (typeof it.rations === 'number' && Number.isFinite(it.rations) && it.rations >= 0) {
      rations += it.rations;
      grams += it.rations * gramosPorRacion;
      matched++;
      continue;
    }
    if (!alimento) {
      unknown.push(`${name} (sin raciones)`);
      continue;
    }
    const gramosIndicados = parseGrams(it.quantity);
    if (gramosIndicados === null) {
      if (alimento.carbsPer100g > 0) unknown.push(`${name} (sin raciones)`);
      continue;
    }
    matched++;
    grams += (alimento.carbsPer100g * gramosIndicados) / 100;
  }
  return { grams, rations, unknown, hasFat, matched };
}

/* ------------------------------------------------------------------ */
/* Curvas                                                               */
/* ------------------------------------------------------------------ */

export function sanitizeModel(modelo?: Partial<PredictModel> | null): PredictModel {
  const modeloPorDefecto = makeDefaultModel();
  const duracionInsulina = Math.min(Math.max(Number(modelo?.diaMin) || modeloPorDefecto.diaMin, 120), 480);
  const picoInsulina = Math.min(Math.max(Number(modelo?.peakMin) || modeloPorDefecto.peakMin, 30), duracionInsulina * 0.45);
  const duracionHidratos = Math.min(Math.max(Number(modelo?.carbMin) || modeloPorDefecto.carbMin, 60), 480);
  const duracionHidratosConGrasa = Math.min(Math.max(Number(modelo?.carbMinFat) || modeloPorDefecto.carbMinFat, duracionHidratos), 600);
  return { diaMin: duracionInsulina, peakMin: picoInsulina, carbMin: duracionHidratos, carbMinFat: duracionHidratosConGrasa };
}

/** Fracción de la dosis que AÚN queda activa a los t minutos (curva exponencial de OpenAPS). */
export function fraccionInsulinaActiva(minutosDesdeDosis: number, model: PredictModel): number {
  const duracionAccion = model.diaMin;
  const minutoPico = model.peakMin;
  if (minutosDesdeDosis <= 0) return 1;
  if (minutosDesdeDosis >= duracionAccion) return 0;
  const constanteTiempo = (minutoPico * (1 - minutoPico / duracionAccion)) / (1 - (2 * minutoPico) / duracionAccion);
  const relacionTiempoDuracion = (2 * constanteTiempo) / duracionAccion;
  const factorEscala = 1 / (1 - relacionTiempoDuracion + (1 + relacionTiempoDuracion) * Math.exp(-duracionAccion / constanteTiempo));
  const fraccion = 1 - factorEscala * (1 - relacionTiempoDuracion) * (((minutosDesdeDosis * minutosDesdeDosis) / (constanteTiempo * duracionAccion * (1 - relacionTiempoDuracion)) - minutosDesdeDosis / constanteTiempo - 1) * Math.exp(-minutosDesdeDosis / constanteTiempo) + 1);
  return Math.min(1, Math.max(0, fraccion));
}

const CARB_DELAY_MIN = 10;

/** Fracción de los hidratos ya absorbida a los t minutos (parabólica, con un pequeño retraso). */
export function carbAbsorbed(minutosDesdeComida: number, durationMin: number): number {
  const minutosTrasRetraso = minutosDesdeComida - CARB_DELAY_MIN;
  if (minutosTrasRetraso <= 0) return 0;
  if (minutosTrasRetraso >= durationMin) return 1;
  const avance = minutosTrasRetraso / durationMin;
  return avance < 0.5 ? 2 * avance * avance : 1 - 2 * (1 - avance) * (1 - avance);
}

/** mg/dL/min típicos de cada flecha del sensor. */
export const ARROW_RATE: Record<Arrow, number> = { up: 2.5, upRight: 1.5, flat: 0, downRight: -1.5, down: -2.5 };
export const MOMENTUM_TAU_MIN = 10;
/**
 * Una previsión por encima de esto (el techo de lectura de los sensores) no es creíble en un niño con insulina pautada: casi seguro hay un dato
 * mal (dosis sin anotar, raciones de más, hora equivocada o factor de sensibilidad inadecuado). En ese caso no se dibuja ni se usa.
 */
export const PRED_MAX_PLAUSIBLE = 400;
/**
 * Por debajo de esto una previsión tampoco es creíble (sería una hipoglucemia grave): casi seguro el factor de sensibilidad o la relación
 * raciones/unidades no encajan con el niño. No se enseña la cifra; se avisa de que el modelo no cuadra.
 */
export const PRED_MIN_PLAUSIBLE = 40;

/**
 * Ajuste del modelo aprendido de las curvas reales del sensor (ver `model-fit.ts`): `a` multiplica el efecto de los hidratos y `b` el de la insulina.
 * Solo se aplica si se calculó con los mismos Ajustes que hay ahora (`key`), porque si cambian el factor o la ratio ya no vale.
 */
export type Slot = 'manana' | 'mediodia' | 'noche';
/** Franjas del día en las que la sensibilidad puede ser distinta (por la hora de inicio de la comida). */
export const SLOTS: Array<{ id: Slot; label: string; from: number; to: number }> = [
  { id: 'manana', label: 'Mañana (hasta las 11 h)', from: 0, to: 660 },
  { id: 'mediodia', label: 'Mediodía (11–17 h)', from: 660, to: 1020 },
  { id: 'noche', label: 'Tarde y noche (desde las 17 h)', from: 1020, to: 1441 },
];
export const slotOf = (minutoDelDia: number): Slot => (SLOTS.find((franja) => minutoDelDia >= franja.from && minutoDelDia < franja.to) ?? SLOTS[2]).id;

export interface SlotFit {
  active: boolean;
  a: number;
  b: number;
  episodes: number;
  points: number;
  rmseBefore: number | null; // error de la previsión con el ajuste general
  rmseAfter: number | null; // error con el ajuste de la franja (validación cruzada)
}

export interface ModelFit {
  /** Ajuste general (todas las comidas). */
  active: boolean;
  a: number;
  b: number;
  episodes: number;
  points: number;
  key: string;
  rmseBefore: number | null;
  rmseAfter: number | null;
  /** Ajuste propio de cada franja del día, si hay datos para ello (si no, se usa el general). */
  slots?: Partial<Record<Slot, SlotFit>>;
  /** Efecto del ejercicio físico aprendido de las comidas con ejercicio (ver `exercise-fit.ts`). */
  exercise?: ExerciseFit;
}
export const NO_FIT: ModelFit = { active: false, a: 1, b: 1, episodes: 0, points: 0, key: '', rmseBefore: null, rmseAfter: null, slots: {} };

/** Contexto de un episodio: lo que necesita una corrección aprendida (ver `residual-ai.ts`). */
export interface ResidualCtx {
  g0: number;
  rate: number; // mg/dL/min de la flecha inicial
  hour: number; // hora decimal de inicio
  carbG: number;
  units: number;
  iob: number;
  fat: boolean;
}
/** Corrección (mg/dL) para cada instante `hs` (min desde el inicio) dada la previsión base `deltas` (mg/dL sobre la glucemia inicial). */
export type ResidualHook = (contexto: ResidualCtx, minutosDesdeInicio: number[], deltas: number[]) => number[];
/** Corrección aprendida activa (la usa solo la curva que se enseña, no la evaluación del modelo). */
export const residualHook = signal<ResidualHook | null>(null);
export const modelFit = signal<ModelFit>(NO_FIT);

/** Clave de los Ajustes de los que depende el ajuste aprendido. */
export function fitKey(ajustes: Settings): string {
  return JSON.stringify([ajustes.isf, ajustes.gramsPerRation, ajustes.unitsPerRation, sanitizeModel(ajustes.model)]);
}

/** Serie del sensor (`[minuto, mg/dL, …]`) → puntos ordenados. */
export function sensorPoints(series: number[] | undefined | null): CurvePoint[] {
  const out: CurvePoint[] = [];
  if (!series) return out;
  for (let indice = 0; indice + 1 < series.length; indice += 2) {
    const minuto = Number(series[indice]);
    const glucosa = Number(series[indice + 1]);
    if (Number.isFinite(minuto) && Number.isFinite(glucosa) && glucosa > 0) out.push({ t: minuto, g: glucosa });
  }
  return out.sort((primero, segundo) => primero.t - segundo.t);
}

/* ------------------------------------------------------------------ */
/* Ejercicio físico                                                     */
/* ------------------------------------------------------------------ */

/** Si no consta la hora de fin de una actividad se supone esta duración. */
export const EJERCICIO_DURACION_SUPUESTA_MIN = 60;
/** Una actividad afecta a una comida si terminó en las horas previas (este máximo, en minutos) o transcurre dentro de la comida. */
export const EJERCICIO_ANTES_MIN = 360;
/** Duración máxima que se tiene en cuenta de una actividad (h): más no se extrapola. */
export const EJERCICIO_DURACION_MAX_H = 3;
/** Tras acabar la actividad el efecto se va desarrollando con esta constante de tiempo (min). */
export const EJERCICIO_TAU_DESPUES_MIN = 120;
/** Tope (mg/dL) de lo que el ejercicio puede mover la curva en una comida. */
export const EJERCICIO_CORRECCION_MAX = 90;
/** Observaciones mínimas para incorporar el ejercicio a la curva (comidas con ejercicio y actividades distintas). */
export const EJERCICIO_MIN_EPISODIOS = 6;
export const EJERCICIO_MIN_ACTIVIDADES = 4;
export const EJERCICIO_MIN_PUNTOS = 30;

export interface ActividadEjercicio {
  id: string;
  tipo: string; // como se anotó («Fútbol»)
  clave: string; // normalizado, para agrupar tipos
  inicio: number; // min del día
  fin: number;
  finSupuesto: boolean; // no constaba la hora de fin
}

/** Lo aprendido para un tipo de actividad: cuánto se aparta de la media (1 = como la media). */
export interface TipoEjercicio {
  nombre: string;
  escala: number;
  episodes: number;
  active: boolean;
}

export interface ExerciseFit {
  /** ¿Se incorpora a la curva? Solo con suficientes observaciones y si mejora el error en validación cruzada. */
  active: boolean;
  episodes: number; // comidas con ejercicio usadas
  activities: number; // actividades distintas
  points: number;
  /** mg/dL por hora de actividad mientras se hace (suele ser negativo: baja). */
  durante: number;
  /** mg/dL por hora de actividad que se acumulan, poco a poco, en las horas siguientes (suele ser negativo). */
  despues: number;
  rmseBefore: number | null;
  rmseAfter: number | null;
  types: Record<string, TipoEjercicio>;
}
export const NO_EXERCISE_FIT: ExerciseFit = { active: false, episodes: 0, activities: 0, points: 0, durante: 0, despues: 0, rmseBefore: null, rmseAfter: null, types: {} };

export function claveActividad(tipo: string | null | undefined): string {
  return normalizarTexto(tipo ?? '') || 'actividad fisica';
}

/** Actividades del día con hora de inicio. Si falta la de fin (o es anterior al inicio) se supone una duración fija. */
export function actividadesDelDia(day: DayRecord): ActividadEjercicio[] {
  const lista: ActividadEjercicio[] = [];
  for (const actividad of day.activities ?? []) {
    const inicio = horaAMinutos(actividad.start);
    if (inicio === null) continue;
    const finAnotado = horaAMinutos(actividad.end);
    const finSupuesto = finAnotado === null || finAnotado <= inicio;
    const tipo = (actividad.type ?? '').trim() || 'actividad física';
    lista.push({ id: actividad.id, tipo, clave: claveActividad(tipo), inicio, fin: finSupuesto ? inicio + EJERCICIO_DURACION_SUPUESTA_MIN : (finAnotado as number), finSupuesto });
  }
  return lista;
}

/** Actividades que afectan a una comida: terminaron en las 6 h previas al ancla, o transcurren/empiezan dentro de su intervalo. */
export function actividadesQueAfectan(actividades: ActividadEjercicio[], minutoAncla: number, horizon: number): ActividadEjercicio[] {
  return actividades.filter((actividad) => (actividad.fin <= minutoAncla && minutoAncla - actividad.fin <= EJERCICIO_ANTES_MIN) || (actividad.inicio < horizon && actividad.fin >= minutoAncla));
}

export function hayEjercicioCerca(day: DayRecord, minutoAncla: number, horizon: number): boolean {
  return actividadesQueAfectan(actividadesDelDia(day), minutoAncla, horizon).length > 0;
}

/** Horas de actividad ya hechas (`durante`) y fracción acumulada del efecto posterior (`despues`, en horas de actividad) en el minuto dado. */
export function regresoresEjercicio(actividad: ActividadEjercicio, minuto: number): { durante: number; despues: number } {
  const duracionHoras = Math.min((actividad.fin - actividad.inicio) / 60, EJERCICIO_DURACION_MAX_H);
  const hechas = Math.min(Math.max(0, Math.min(minuto, actividad.fin) - actividad.inicio) / 60, EJERCICIO_DURACION_MAX_H);
  const despues = minuto > actividad.fin ? duracionHoras * (1 - Math.exp(-(minuto - actividad.fin) / EJERCICIO_TAU_DESPUES_MIN)) : 0;
  return { durante: hechas, despues };
}

/** Efecto acumulado del ejercicio (mg/dL) en el minuto dado, con lo aprendido; 0 si no se ha incorporado. */
export function efectoEjercicio(actividades: ActividadEjercicio[], ajuste: ExerciseFit | null, minuto: number): number {
  if (!ajuste || !ajuste.active) return 0;
  let total = 0;
  for (const actividad of actividades) {
    const tipo = ajuste.types[actividad.clave];
    const escala = tipo?.active ? tipo.escala : 1;
    const regresores = regresoresEjercicio(actividad, minuto);
    total += escala * (ajuste.durante * regresores.durante + ajuste.despues * regresores.despues);
  }
  return total;
}

/** Ajuste de hidratos/insulina que se usa en una comida: el de su franja del día si lo hay, y si no el general (o ninguno). */
export function ajusteDelEpisodio(fit: ModelFit | null, ajustes: Settings, minutoAncla: number): { a: number; b: number; usa: boolean } {
  const valido = !!fit && fit.key === fitKey(ajustes);
  const ajusteFranja = valido ? fit?.slots?.[slotOf(minutoAncla)] : undefined;
  const elegido = ajusteFranja?.active ? ajusteFranja : valido && fit?.active ? fit : null;
  return { a: elegido ? elegido.a : 1, b: elegido ? elegido.b : 1, usa: !!elegido };
}

/* ------------------------------------------------------------------ */
/* Eventos del día                                                      */
/* ------------------------------------------------------------------ */

export interface InsulinEvent {
  t: number;
  units: number;
  label: string;
}
export interface CarbEvent {
  /** Comida de la que sale (si la hay): sirve para no perder los hidratos que se toman ANTES de inyectar. */
  mealId?: string;
  t: number;
  grams: number;
  durationMin: number;
  label: string;
}

export interface DayEvents {
  insulin: InsulinEvent[];
  carbs: CarbEvent[];
  /** Cosas que impiden usarlas en el modelo (se muestran como avisos de fiabilidad). */
  issues: Array<{ mealId: string; text: string }>;
}

export function dayEvents(day: DayRecord, ajustes: Settings, foods: Food[]): DayEvents {
  const model = sanitizeModel(ajustes.model);
  const gramosPorRacion = ajustes.gramsPerRation > 0 ? ajustes.gramsPerRation : 10;
  const out: DayEvents = { insulin: [], carbs: [], issues: [] };

  for (const comida of day.meals) {
    if (comida.kind !== 'rapida') continue;
    const minutoInyeccion = horaAMinutos(comida.before.time);
    const units = comida.before.units ?? 0;
    const items = comida.items.filter((alimento) => alimento.name?.trim());

    if (units > 0) {
      if (minutoInyeccion === null) out.issues.push({ mealId: comida.injectionId, text: `${comida.name}: falta la hora de la dosis; no se puede incluir en la previsión.` });
      else out.insulin.push({ t: minutoInyeccion, units, label: comida.name });
    }
    if (items.length) {
      const estimacion = mealCarbs(comida, foods, gramosPorRacion);
      const minutoComida = horaAMinutos(comida.foodTime) ?? minutoInyeccion;
      if (estimacion.unknown.length) {
        out.issues.push({ mealId: comida.injectionId, text: `${comida.name}: no se han podido estimar los hidratos de ${estimacion.unknown.join(', ')}.` });
      }
      if (estimacion.grams > 0) {
        if (minutoComida === null) out.issues.push({ mealId: comida.injectionId, text: `${comida.name}: falta la hora de la comida.` });
        else out.carbs.push({ mealId: comida.injectionId, t: minutoComida, grams: estimacion.grams, durationMin: estimacion.hasFat ? model.carbMinFat : model.carbMin, label: comida.name });
      }
    }
  }
  for (const lecturaExtra of day.extras) {
    const gramos = (lecturaExtra.extraRations ?? 0) * gramosPorRacion;
    const minuto = horaAMinutos(lecturaExtra.time);
    if (gramos > 0 && minuto !== null) out.carbs.push({ t: minuto, grams: gramos, durationMin: model.carbMin, label: 'Raciones adicionales' });
  }
  return out;
}

/**
 * Insulina rápida activa (U) en el minuto t, según las dosis registradas.
 * `onlyBefore`: si se indica, solo cuenta las dosis anteriores a ese minuto
 * (sirve para saber cuánta insulina "heredada" había al empezar una comida).
 */
export function insulinaActivaEn(events: DayEvents, minuto: number, ajustes: Settings, onlyBefore = Infinity): number {
  const model = sanitizeModel(ajustes.model);
  let unidadesActivas = 0;
  for (const dosis of events.insulin) if (dosis.t <= minuto && dosis.t < onlyBefore) unidadesActivas += dosis.units * fraccionInsulinaActiva(minuto - dosis.t, model);
  return unidadesActivas;
}

/* ------------------------------------------------------------------ */
/* Predicción por comida                                                */
/* ------------------------------------------------------------------ */

export interface CurvePoint {
  t: number; // minutos del día
  g: number; // mg/dL
}

export type Level = 'info' | 'atencion' | 'alerta' | 'ok';
export interface Recommendation {
  level: Level;
  code: string;
  text: string;
}

export interface Deviation {
  t: number;
  measured: number;
  predicted: number;
  dev: number;
  label: string;
}

export interface Episode {
  mealId: string;
  name: string;
  t0: number;
  g0: number;
  arrow: Arrow | null;
  points: CurvePoint[];
  nadir: CurvePoint | null;
  peak: CurvePoint | null;
  endG: number | null;
  iobStart: number;
  deviations: Deviation[];
  meanDev: number | null;
  confidence: 'alta' | 'media' | 'baja';
  recs: Recommendation[];
  /** Pico que habría salido si la previsión no se hubiera descartado por imposible (solo si se descartó). */
  rawPeak?: number;
  /** Idem por abajo: la mínima que habría salido si se descartó por irreal (hipoglucemia imposible). */
  rawNadir?: number;
  ctx?: ResidualCtx;
  /** Glucemia estimada (previsión + error filtrado) en `nowT`. */
  nowEst?: number;
  /** Si hay una lectura posterior al ancla (sensor o medición anotada), la previsión futura se rehízo desde ella. */
  nowT?: number;
  nowG?: number;
  /** Actividad física que afecta a esta comida y si lo aprendido se ha incorporado a la curva. */
  ejercicio?: { actividades: ActividadEjercicio[]; incorporado: boolean; observaciones: number; efecto: number | null; efectoT: number };
}

export interface MeasuredPoint {
  t: number;
  g: number;
  arrow: Arrow | null;
  kind: 'before' | 'after' | 'monitor' | 'capilar' | 'ejercicio';
  label: string;
  note?: string;
}

export interface DayAnalysis {
  measured: MeasuredPoint[];
  doses: Array<{ t: number; units: number; label: string }>;
  episodes: Episode[];
  /** Avisos generales (falta configuración, datos incompletos…). */
  general: Recommendation[];
  ready: boolean;
}

export const DEVIATION_TOLERANCE = 25; // mg/dL: por debajo se considera "acorde"
export const DEVIATION_ALERT = 40; // mg/dL: a partir de aquí se explica la desviación

/** Efecto acumulado de comidas (c, sube) e insulina (i, baja), en mg/dL positivos, en el minuto t. */
export function effectParts(eventos: DayEvents, minuto: number, factorSensibilidad: number, gramosPorUnidad: number, model: PredictModel, until: number): { c: number; i: number } {
  const efectoPorGramo = factorSensibilidad / gramosPorUnidad; // mg/dL por gramo
  let efectoHidratos = 0;
  let efectoInsulina = 0;
  for (const eventoHidratos of eventos.carbs) if (eventoHidratos.t < until) efectoHidratos += efectoPorGramo * eventoHidratos.grams * carbAbsorbed(minuto - eventoHidratos.t, eventoHidratos.durationMin);
  for (const eventoInsulina of eventos.insulin) if (eventoInsulina.t < until) efectoInsulina += factorSensibilidad * eventoInsulina.units * (1 - fraccionInsulinaActiva(minuto - eventoInsulina.t, model));
  return { c: efectoHidratos, i: efectoInsulina };
}

/** Efecto neto (mg/dL) en el minuto t, con el ajuste aprendido (a = hidratos, b = insulina). */
function effect(eventos: DayEvents, minuto: number, factorSensibilidad: number, gramosPorUnidad: number, model: PredictModel, until: number, multiplicadorHidratos = 1, multiplicadorInsulina = 1): number {
  const partes = effectParts(eventos, minuto, factorSensibilidad, gramosPorUnidad, model, until);
  return multiplicadorHidratos * partes.c - multiplicadorInsulina * partes.i;
}

function measuredPoints(day: DayRecord): MeasuredPoint[] {
  const out: MeasuredPoint[] = [];
  const add = (lectura: Reading, kind: MeasuredPoint['kind'], label: string, note?: string) => {
    const minuto = horaAMinutos(lectura.time);
    if (minuto === null || lectura.value === null || lectura.value === undefined) return;
    out.push({ t: minuto, g: lectura.value, arrow: lectura.arrow, kind, label, note });
  };
  for (const comida of day.meals) {
    add(comida.before, 'before', comida.kind === 'lenta' ? comida.name : `Antes de ${comida.name.toLowerCase()}`);
    add(comida.after, 'after', `Al terminar ${comida.name.toLowerCase()}`);
  }
  for (const lecturaExtra of day.extras) add(lecturaExtra, lecturaExtra.source === 'capilar' ? 'capilar' : 'monitor', 'Medición intermedia', lecturaExtra.note);
  for (const actividad of day.activities) {
    // las lecturas de ejercicio no llevan hora propia: se sitúan en el inicio y el final del intervalo
    const minutoInicio = horaAMinutos(actividad.start);
    const minutoFin = horaAMinutos(actividad.end);
    if (minutoInicio !== null && actividad.before.value !== null) out.push({ t: minutoInicio, g: actividad.before.value, arrow: actividad.before.arrow, kind: 'ejercicio', label: `Antes de ${actividad.type || 'ejercicio'}` });
    if (minutoFin !== null && actividad.after.value !== null) out.push({ t: minutoFin, g: actividad.after.value, arrow: actividad.after.arrow, kind: 'ejercicio', label: `Al terminar ${actividad.type || 'ejercicio'}` });
  }
  return out.sort((primero, segundo) => primero.t - segundo.t);
}

export function analyzeDay(day: DayRecord, ajustes: Settings, foods: Food[], fit: ModelFit | null = modelFit(), residual: ResidualHook | null = null): DayAnalysis {
  const model = sanitizeModel(ajustes.model);
  const fitOk = !!fit && fit.key === fitKey(ajustes);
  const puntosSensor = sensorPoints(day.sensor);
  const factorSensibilidad = ajustes.isf && ajustes.isf > 0 ? ajustes.isf : 0;
  const gramosPorRacion = ajustes.gramsPerRation > 0 ? ajustes.gramsPerRation : 10;
  const unidadesPorRacion = ajustes.unitsPerRation > 0 ? ajustes.unitsPerRation : 1;
  const gramosPorUnidad = gramosPorRacion / unidadesPorRacion;
  const target = ajustes.targetGlucose && ajustes.targetGlucose > 0 ? ajustes.targetGlucose : 150;

  const measured = measuredPoints(day);
  const events = dayEvents(day, ajustes, foods);
  const doses = day.meals
    .filter((comida) => (comida.before.units ?? 0) > 0 && horaAMinutos(comida.before.time) !== null)
    .map((comida) => ({ t: horaAMinutos(comida.before.time) as number, units: comida.before.units as number, label: `${comida.name} (${comida.kind === 'lenta' ? 'lenta' : 'rápida'})` }));

  const general: Recommendation[] = [];
  const result: DayAnalysis = { measured, doses, episodes: [], general, ready: false };

  if (!factorSensibilidad) {
    general.push({
      level: 'info',
      code: 'sin-fs',
      text: 'Para ver la curva prevista, calcula el factor de sensibilidad en Ajustes (insulina diaria total).',
    });
    return result;
  }
  result.ready = true;

  // Anclas: cada comida de rápida con glucemia y hora previas
  const rapid = day.meals.filter((comida) => comida.kind === 'rapida');
  const anchors = rapid
    .map((comida) => ({ m: comida, t0: horaAMinutos(comida.before.time), g0: comida.before.value }))
    .filter((ancla): ancla is { m: Meal; t0: number; g0: number } => ancla.t0 !== null && ancla.g0 !== null && ancla.g0 !== undefined)
    .sort((primero, segundo) => primero.t0 - segundo.t0);

  const startedMeals = rapid.filter((comida) => comida.before.value !== null || (comida.before.units ?? 0) > 0 || comida.items.length > 0);
  for (const comida of startedMeals) {
    if (!anchors.some((ancla) => ancla.m.injectionId === comida.injectionId) && (comida.before.units ?? 0) > 0) {
      general.push({ level: 'info', code: 'sin-ancla', text: `${comida.name}: sin glucemia y hora previas no se puede calcular la previsión.` });
    }
  }
  for (const aviso of events.issues) general.push({ level: 'info', code: 'dato', text: aviso.text });

  for (let indiceAncla = 0; indiceAncla < anchors.length; indiceAncla++) {
    const { m: comida, t0: minutoAncla, g0: glucosaAncla } = anchors[indiceAncla];
    const minutoSiguienteAncla = indiceAncla + 1 < anchors.length ? anchors[indiceAncla + 1].t0 : Infinity;
    const horizon = Math.min(minutoAncla + model.diaMin, minutoSiguienteAncla);
    const recomendaciones: Recommendation[] = [];
    const episodio: Episode = {
      mealId: comida.injectionId,
      name: comida.name,
      t0: minutoAncla,
      g0: glucosaAncla,
      arrow: comida.before.arrow,
      points: [],
      nadir: null,
      peak: null,
      endG: null,
      iobStart: insulinaActivaEn(events, minutoAncla, ajustes, minutoAncla - 1),
      deviations: [],
      meanDev: null,
      confidence: 'alta',
      recs: recomendaciones,
    };

    // los hidratos de esta comida cuentan aunque se empiecen a tomar antes de inyectar (inyección tardía o «pre-bolus» negativo)
    const hidratosDelEpisodio = events.carbs.filter((eventoHidratos) => eventoHidratos.mealId === comida.injectionId || (eventoHidratos.t >= minutoAncla - 1 && eventoHidratos.t < horizon));
    const insulinaDelEpisodio = events.insulin.filter((eventoInsulina) => eventoInsulina.t >= minutoAncla - 1 && eventoInsulina.t < horizon);

    // --- Precondiciones: cuándo NO se predice ---
    const clasificacion = classify(glucosaAncla, comida.before.arrow);
    if (glucosaAncla < 70) {
      recomendaciones.push({ level: 'alerta', code: 'hipo-inicial', text: `Glucemia inicial ${glucosaAncla} mg/dL (hipoglucemia): no se calcula previsión. Sigue el protocolo de hipoglucemia de vuestro equipo médico.` });
      episodio.confidence = 'baja';
      result.episodes.push(episodio);
      continue;
    }
    if (!hidratosDelEpisodio.length && !insulinaDelEpisodio.length && episodio.iobStart < 0.25) {
      // Sin comida, sin insulina y sin insulina previa activa: nada que predecir
      result.episodes.push(episodio);
      continue;
    }

    // --- Datos incoherentes: no se predice ---
    const gramosHidratos = hidratosDelEpisodio.reduce((acumulado, eventoHidratos) => acumulado + eventoHidratos.grams, 0);
    if (gramosHidratos > 0 && !insulinaDelEpisodio.length && comida.before.units == null) {
      recomendaciones.push({
        level: 'atencion',
        code: 'sin-dosis',
        text: `${comida.name}: hay hidratos anotados (≈ ${Math.round(gramosHidratos)} g) pero no hay dosis de insulina. Anota las unidades (y la hora) para ver la previsión; sin ellas saldría una subida que no es real. Si de verdad no se ha puesto insulina, anota 0 U.`,
      });
      episodio.confidence = 'baja';
      result.episodes.push(episodio);
      continue;
    }

    // --- Curva ---
    // ajuste aprendido: el de la franja del día si lo hay, y si no el general
    const ajusteElegido = ajusteDelEpisodio(fit, ajustes, minutoAncla);
    const multiplicadorHidratos = ajusteElegido.a;
    const multiplicadorInsulina = ajusteElegido.b;
    const usaAjuste = ajusteElegido.usa;
    // ejercicio: las actividades que afectan a esta comida y, si ya se ha aprendido su efecto, cuánto mueve la curva
    const actividadesAfectan = actividadesQueAfectan(actividadesDelDia(day), minutoAncla, horizon);
    const ajusteEjercicio = fitOk && fit?.exercise?.active ? fit.exercise : null;
    const efectoEjercicioInicial = efectoEjercicio(actividadesAfectan, ajusteEjercicio, minutoAncla);
    const correccionEjercicio = (minuto: number): number => Math.max(-EJERCICIO_CORRECCION_MAX, Math.min(EJERCICIO_CORRECCION_MAX, efectoEjercicio(actividadesAfectan, ajusteEjercicio, minuto) - efectoEjercicioInicial));
    // 1) Previsión «pura» desde el ancla (es la que se compara con lo medido para evaluar el modelo)
    const efectoInicial = effect(events, minutoAncla, factorSensibilidad, gramosPorUnidad, model, horizon, multiplicadorHidratos, multiplicadorInsulina);
    const pendiente = comida.before.arrow ? ARROW_RATE[comida.before.arrow] : 0;
    const paso = 5;
    const prevision: CurvePoint[] = [];
    for (let minuto = minutoAncla; minuto <= horizon + 0.01; minuto += paso) {
      const inercia = pendiente * MOMENTUM_TAU_MIN * (1 - Math.exp(-(minuto - minutoAncla) / MOMENTUM_TAU_MIN));
      const glucosaPrevista = glucosaAncla + (effect(events, minuto, factorSensibilidad, gramosPorUnidad, model, horizon, multiplicadorHidratos, multiplicadorInsulina) - efectoInicial) + correccionEjercicio(minuto) + inercia;
      prevision.push({ t: minuto, g: Math.max(0, Math.round(glucosaPrevista * 10) / 10) });
    }
    episodio.ctx = {
      g0: glucosaAncla,
      rate: pendiente,
      hour: minutoAncla / 60,
      carbG: gramosHidratos,
      units: insulinaDelEpisodio.reduce((acumulado, eventoInsulina) => acumulado + eventoInsulina.units, 0),
      iob: episodio.iobStart,
      fat: hidratosDelEpisodio.some((eventoHidratos) => eventoHidratos.durationMin > model.carbMin),
    };
    // corrección aprendida (opcional, solo si el usuario la ha activado y ha superado su validación)
    if (residual) {
      const minutosDesdeInicio = prevision.map((punto) => punto.t - minutoAncla);
      const correccionAprendida = residual(episodio.ctx, minutosDesdeInicio, prevision.map((punto) => punto.g - glucosaAncla));
      for (let indice = 0; indice < prevision.length; indice++) prevision[indice].g = Math.max(0, Math.round((prevision[indice].g + (correccionAprendida[indice] || 0)) * 10) / 10);
    }
    const at = (minuto: number): number => predictedAt({ points: prevision } as Episode, minuto) ?? prevision[prevision.length - 1].g;

    // 2) Filtro de Kalman: con las lecturas posteriores al ancla (serie del sensor y mediciones anotadas) se estima cuánto se aparta la
    //    realidad de la previsión y cómo evoluciona esa diferencia; la parte futura de la curva se corrige con ello (ver kalman.ts).
    const lecturasConocidas: Array<{ t: number; g: number; r: number }> = [
      ...puntosSensor.filter((punto) => punto.t > minutoAncla && punto.t <= horizon).map((punto) => ({ t: punto.t, g: punto.g, r: KALMAN.rSensor })),
      ...measured.filter((punto) => punto.t > minutoAncla && punto.t <= horizon).map((punto) => ({ t: punto.t, g: punto.g, r: KALMAN.rManual })),
    ].sort((primero, segundo) => primero.t - segundo.t);
    const ultimaLectura = lecturasConocidas.length ? lecturasConocidas[lecturasConocidas.length - 1] : null;
    let puntos: CurvePoint[] = prevision;
    if (ultimaLectura && ultimaLectura.t < horizon - 10) {
      let estadoKalman = iniciarKalman(minutoAncla);
      for (const lectura of lecturasConocidas) {
        estadoKalman = predecirKalman(estadoKalman, lectura.t);
        estadoKalman = corregirKalman(estadoKalman, lectura.g - at(lectura.t), lectura.r);
      }
      const estimacion = at(ultimaLectura.t) + estadoKalman.e;
      puntos = prevision.filter((punto) => punto.t < ultimaLectura.t);
      puntos.push({ t: ultimaLectura.t, g: Math.max(0, Math.round(estimacion * 10) / 10) });
      let minutoPaso = minutoAncla + Math.floor((ultimaLectura.t - minutoAncla) / paso + 1) * paso;
      for (; minutoPaso <= horizon + 0.01; minutoPaso += paso) {
        const estadoPrevisto = predecirKalman(estadoKalman, minutoPaso);
        puntos.push({ t: minutoPaso, g: Math.max(0, Math.round((at(minutoPaso) + estadoPrevisto.e) * 10) / 10) });
      }
      episodio.nowT = ultimaLectura.t;
      episodio.nowG = ultimaLectura.g;
      episodio.nowEst = Math.round(estimacion);
      void desviacionKalman;
    }
    const implausible = (glucosa: number) => glucosa > PRED_MAX_PLAUSIBLE || glucosa < PRED_MIN_PLAUSIBLE;
    const minutoDesde = episodio.nowT ?? minutoAncla;
    // la parte anterior a la última lectura ya no es una previsión: si era absurda, simplemente no se dibuja
    if (episodio.nowT !== undefined && puntos.some((punto) => punto.t < minutoDesde && implausible(punto.g))) puntos = puntos.filter((punto) => punto.t >= minutoDesde);
    episodio.points = puntos;
    const future = puntos.filter((punto) => punto.t >= minutoDesde);
    episodio.nadir = future.reduce((acumulado, elemento) => (elemento.g < acumulado.g ? elemento : acumulado));
    episodio.peak = future.reduce((acumulado, elemento) => (elemento.g > acumulado.g ? elemento : acumulado));
    episodio.endG = puntos[puntos.length - 1]?.g ?? null;

    if (episodio.peak.g > PRED_MAX_PLAUSIBLE || episodio.nadir.g < PRED_MIN_PLAUSIBLE) {
      // Imposible con insulina pautada: se descarta la curva y se explica qué revisar, en vez de enseñar un valor alarmante e irreal.
      const high = episodio.peak.g > PRED_MAX_PLAUSIBLE;
      episodio.rawPeak = Math.round(episodio.peak.g);
      episodio.rawNadir = Math.round(episodio.nadir.g);
      episodio.points = [];
      episodio.nadir = null;
      episodio.peak = null;
      episodio.endG = null;
      episodio.confidence = 'baja';
      recomendaciones.push({
        level: 'atencion',
        code: 'prevision-imposible',
        text: high
          ? `${comida.name}: con los datos anotados la previsión pasaría de ${PRED_MAX_PLAUSIBLE} mg/dL (≈ ${episodio.rawPeak}), algo que no es creíble con la insulina puesta con regularidad, así que no se dibuja. ` +
            `Casi seguro hay un dato por revisar: raciones de más (¿alguna de un alimento sin hidratos?), una dosis sin anotar o con la hora equivocada, o un factor de sensibilidad o una relación raciones/unidades en Ajustes que no corresponde. ` +
            `Esto no es un aviso médico: si dudas de la glucemia real, mide.`
          : `${comida.name}: con los datos anotados el modelo bajaría de ${PRED_MIN_PLAUSIBLE} mg/dL (≈ ${episodio.rawNadir}), algo que no coincide con lo que se ha medido, así que no se dibuja ni se avisa con esa cifra. ` +
            `Lo más probable es que el factor de sensibilidad (sale de la insulina diaria total) o la relación raciones/unidades de Ajustes no encajen con cómo responde el niño, o que falte anotar algún hidrato. ` +
            `Esto no es un aviso médico: manda la glucemia real, y si la tendencia del sensor es descendente, mide.`,
      });
      result.episodes.push(episodio);
      continue;
    }

    // --- Desviaciones frente a lo medido en este episodio (siempre contra la previsión «pura», no la rehecha) ---
    const pure = { points: prevision } as Episode;
    for (const puntoMedido of measured) {
      if (puntoMedido.t <= minutoAncla || puntoMedido.t > horizon) continue;
      const prevista = predictedAt(pure, puntoMedido.t);
      if (prevista === null) continue;
      episodio.deviations.push({ t: puntoMedido.t, measured: puntoMedido.g, predicted: prevista, dev: puntoMedido.g - prevista, label: puntoMedido.label });
    }
    if (episodio.deviations.length) episodio.meanDev = episodio.deviations.reduce((acumulado, desviacion) => acumulado + desviacion.dev, 0) / episodio.deviations.length;

    // --- Fiabilidad ---
    const mealIssues = events.issues.filter((aviso) => aviso.mealId === comida.injectionId);
    let penalizacion = mealIssues.length + (actividadesAfectan.length ? 1 : 0) + (episodio.iobStart > 2 ? 1 : 0);
    if (comida.items.length === 0 && (comida.before.units ?? 0) > 0) penalizacion += 1;
    episodio.confidence = penalizacion === 0 ? 'alta' : penalizacion === 1 ? 'media' : 'baja';

    /* ---------------- Subalgoritmo de recomendaciones ---------------- */

    // R1 · riesgo de hipoglucemia prevista (solo del futuro: lo ya medido no es una previsión)
    const textoLecturas = episodio.nowT !== undefined ? ` (previsión corregida con las lecturas hasta las ${formatearHora(episodio.nowT)}; última lectura ${Math.round(episodio.nowG as number)} mg/dL)` : '';
    if (episodio.nowG !== undefined && episodio.nowG < 70) {
      recomendaciones.push({ level: 'alerta', code: 'hipo-actual', text: `La última lectura (${formatearHora(episodio.nowT as number)}) fue ${Math.round(episodio.nowG)} mg/dL: sigue el protocolo de hipoglucemia de vuestro equipo médico.` });
    }
    const minimaFutura = episodio.nadir && episodio.nadir.t > minutoDesde + 4 ? episodio.nadir : null;
    if (minimaFutura && minimaFutura.g < 70 && !(episodio.nowG !== undefined && episodio.nowG < 70)) {
      // sin lecturas posteriores ni ajuste con las curvas reales, la cifra sale solo de las reglas generales de Ajustes: se avisa, pero con menos alarma
      const contrastada = usaAjuste || episodio.nowT !== undefined;
      recomendaciones.push({
        level: contrastada ? 'alerta' : 'atencion',
        code: 'hipo-prevista',
        text:
          `Se prevé bajar a ≈${Math.round(minimaFutura.g)} mg/dL hacia las ${formatearHora(minimaFutura.t)}${textoLecturas}. Valora medir antes de esa hora y tener a mano hidratos de acción rápida, según vuestro protocolo.` +
          (contrastada ? '' : ' Ojo: esta cifra sale solo de los factores de Ajustes, sin contrastar con las curvas reales del sensor de este niño; puede estar exagerada.'),
      });
    } else if (minimaFutura && minimaFutura.g < 90 && minimaFutura.t > minutoDesde + 20) {
      recomendaciones.push({
        level: 'atencion',
        code: 'bajada-prevista',
        text: `La previsión baja hasta ≈${Math.round(minimaFutura.g)} mg/dL hacia las ${formatearHora(minimaFutura.t)}${textoLecturas}: conviene vigilar la tendencia en ese tramo.`,
      });
    }

    // R2 · pico alto previsto
    if (episodio.peak && episodio.peak.g > 350) {
      recomendaciones.push({
        level: 'alerta',
        code: 'pico-muy-alto',
        text: `Pico previsto ≈${Math.round(episodio.peak.g)} mg/dL hacia las ${formatearHora(episodio.peak.t)}. Si la glucemia se mantiene muy alta, sigue la pauta del equipo médico (p. ej. cuándo comprobar cetonas).`,
      });
    } else if (episodio.peak && episodio.peak.g > 250) {
      recomendaciones.push({
        level: 'atencion',
        code: 'pico-alto',
        text: `Pico previsto ≈${Math.round(episodio.peak.g)} mg/dL hacia las ${formatearHora(episodio.peak.t)}. Si se repite en varios días, comentad con el equipo médico el momento del bolo (antes de comer) o la ratio.`,
      });
    }

    // R3 · final del episodio alto (dosis corta / hidratos infraestimados)
    if (episodio.endG !== null && episodio.endG > 180 && horizon - minutoAncla >= model.diaMin - 1) {
      recomendaciones.push({
        level: 'info',
        code: 'final-alto',
        text: `Al terminar la acción de la insulina (≈${formatearHora(horizon)}) la previsión queda en ≈${Math.round(episodio.endG)} mg/dL: la dosis podría quedarse corta o los hidratos estar infraestimados.`,
      });
    }

    // R4 · dosis registrada frente a la calculada por ratio (+ corrección por glucemia alta)
    const estimacionHidratos = mealCarbs(comida, foods, gramosPorRacion);
    if (estimacionHidratos.grams > 0 && (comida.before.units ?? 0) > 0) {
      const dosisPorRatio = (estimacionHidratos.grams / gramosPorRacion) * unidadesPorRacion;
      const correccionGlucemia = glucosaAncla > target ? Math.round((glucosaAncla - target) / factorSensibilidad) : 0;
      const expected = dosisPorRatio + correccionGlucemia;
      const given = comida.before.units as number;
      if (Math.abs(given - expected) >= 1 && Math.abs(given - dosisPorRatio) >= 1) {
        const sentido = given < expected ? 'inferior' : 'superior';
        recomendaciones.push({
          level: 'info',
          code: 'dosis-distinta',
          text: `Dosis registrada ${formatearCantidad(given)} U, ${sentido} a la que salen los datos (${formatearCantidad(dosisPorRatio)} U por la ratio${correccionGlucemia ? ` + ${correccionGlucemia} U de corrección` : ''} ≈ ${formatearCantidad(expected)} U). Puede ser intencionado; si no, revisa las cantidades.`,
        });
      }
    }

    // R4b · raciones anotadas frente a las previstas para esta comida (Ajustes)
    const planned = planCarbs(ajustes.injections.find((inyeccion) => inyeccion.id === comida.injectionId)?.plan);
    if (planned > 0 && estimacionHidratos.matched > 0) {
      const diff = estimacionHidratos.rations - planned;
      if (Math.abs(diff) >= 1) {
        const units = Math.abs(diff) * unidadesPorRacion;
        const efectoTexto = factorSensibilidad > 0 ? ` (≈ ${Math.round(units * factorSensibilidad)} mg/dL)` : '';
        recomendaciones.push({
          level: 'info',
          code: 'raciones-previstas',
          text: `Raciones de hidratos anotadas: ${formatearCantidad(estimacionHidratos.rations, 2)}, ${formatearCantidad(Math.abs(diff), 2)} ${diff < 0 ? 'menos' : 'más'} que las previstas (${formatearCantidad(planned)}; las verduras no cuentan). Esa diferencia equivale a ≈ ${formatearCantidad(units)} U${efectoTexto}: si la glucemia se desvió, puede explicarlo.`,
        });
      }
    }

    // R5 · insulina activa de comidas anteriores
    if (episodio.iobStart >= 1) {
      recomendaciones.push({
        level: episodio.iobStart > 2 && glucosaAncla < 120 ? 'atencion' : 'info',
        code: 'iob-previa',
        text: `Al empezar quedaban ≈${formatearCantidad(episodio.iobStart)} U de rápida activa de dosis anteriores (ya incluidas en la previsión).`,
      });
    }

    // R6 · tendencia a la baja en el momento de inyectar
    if (comida.before.arrow && (comida.before.arrow === 'down' || comida.before.arrow === 'downRight') && glucosaAncla <= 110 && (comida.before.units ?? 0) > 0) {
      recomendaciones.push({
        level: 'atencion',
        code: 'flecha-abajo',
        text: `Se inyectó con glucemia ${glucosaAncla} y tendencia a la baja: vigila las siguientes lecturas.`,
      });
    }

    // R7 · ejercicio cerca: si ya se ha aprendido su efecto se incorpora a la curva; si no, se avisa de que el modelo no lo incluye
    if (actividadesAfectan.length) {
      const instanteEfecto = Math.min(horizon, minutoAncla + 240);
      const incorporado = !!ajusteEjercicio;
      const efecto = incorporado ? Math.round(correccionEjercicio(instanteEfecto)) : null;
      const aprendido = fit?.exercise;
      const observaciones = aprendido?.episodes ?? 0;
      const faltanDatos = !aprendido || aprendido.episodes < EJERCICIO_MIN_EPISODIOS || aprendido.activities < EJERCICIO_MIN_ACTIVIDADES || aprendido.points < EJERCICIO_MIN_PUNTOS;
      episodio.ejercicio = { actividades: actividadesAfectan, incorporado, observaciones, efecto, efectoT: instanteEfecto };
      const lista = actividadesAfectan.map((actividad) => `${actividad.tipo}, ${formatearHora(actividad.inicio)}–${formatearHora(actividad.fin)}${actividad.finSupuesto ? ' (hora de fin supuesta)' : ''}`).join('; ');
      const alcance = `Ha habido actividad física (${lista}) en el intervalo que afecta a esta comida (${comida.name}).`;
      recomendaciones.push({
        level: 'atencion',
        code: 'ejercicio',
        text: incorporado
          ? `${alcance} Se han incorporado estos datos a la curva prevista tras ${observaciones} observaciones de comidas con ejercicio (efecto estimado ≈ ${(efecto as number) > 0 ? '+' : ''}${efecto} mg/dL hacia las ${formatearHora(instanteEfecto)}). Es una estimación aprendida, no una medida: el ejercicio puede aumentar el riesgo de bajadas también horas después, así que ante cualquier duda, mide.`
          : faltanDatos
            ? `${alcance} Todavía no hay suficientes observaciones (${observaciones} comidas con ejercicio y ${aprendido?.activities ?? 0} actividades distintas; hacen falta ${EJERCICIO_MIN_EPISODIOS} y ${EJERCICIO_MIN_ACTIVIDADES}) para incorporarlo a la curva, así que esta previsión no lo incluye y es menos fiable. El ejercicio suele aumentar el riesgo de bajadas, también horas después.`
            : `${alcance} Hay ${observaciones} comidas con ejercicio, pero todavía no se ve un efecto claro y constante que mejore la previsión, así que no se incorpora a la curva y esta previsión es menos fiable. El ejercicio suele aumentar el riesgo de bajadas, también horas después.`,
      });
    }

    // R7b · sin hora de comida: se supone que se empieza a comer al inyectar (espera 0 min)
    if ((comida.before.units ?? 0) > 0 && gramosHidratos > 0 && horaAMinutos(comida.foodTime) === null) {
      recomendaciones.push({
        level: 'info',
        code: 'sin-hora-comida',
        text:
          `${comida.name}: no consta la hora a la que se empezó a comer, así que la previsión supone que fue justo al inyectar (espera de 0 min). ` +
          `Si esperasteis antes de comer, anótala en «Hora a la que va a comer»: la curva cambia (el pico suele salir más bajo y la bajada antes).`,
      });
    }

    // R8 · calidad de datos
    for (const aviso of mealIssues) recomendaciones.push({ level: 'info', code: 'dato', text: aviso.text });
    if (clasificacion?.cls === 'hiper' || glucosaAncla > 350) {
      recomendaciones.push({ level: 'alerta', code: 'hiper-inicial', text: `Glucemia inicial ${glucosaAncla} mg/dL (hiperglucemia). Sigue la pauta del equipo médico (p. ej. cetonas, corrección).` });
    }

    // R9 · desviación frente a lo medido
    if (episodio.deviations.length) {
      const worst = episodio.deviations.reduce((acumulado, elemento) => (Math.abs(elemento.dev) > Math.abs(acumulado.dev) ? elemento : acumulado));
      if (worst.dev >= DEVIATION_ALERT) {
        recomendaciones.push({
          level: 'atencion',
          code: 'desv-alta',
          text: `A las ${formatearHora(worst.t)} la glucemia fue ${Math.round(worst.measured)}, +${Math.round(worst.dev)} mg/dL sobre lo previsto (${Math.round(worst.predicted)}). Posibles causas: hidratos infraestimados, bolo tardío respecto a la comida, grasas/proteínas que retrasan la absorción, estrés o enfermedad.`,
        });
      } else if (worst.dev <= -DEVIATION_ALERT) {
        recomendaciones.push({
          level: 'atencion',
          code: 'desv-baja',
          text: `A las ${formatearHora(worst.t)} la glucemia fue ${Math.round(worst.measured)}, ${Math.round(worst.dev)} mg/dL bajo lo previsto (${Math.round(worst.predicted)}). Posibles causas: dosis algo alta, ejercicio, o no comió todo lo anotado.`,
        });
      } else if (Math.abs(worst.dev) <= DEVIATION_TOLERANCE) {
        recomendaciones.push({ level: 'ok', code: 'desv-ok', text: 'La evolución medida coincide con la prevista (dentro de ±25 mg/dL).' });
      }
    }

    result.episodes.push(episodio);
  }

  return result;
}

export function predictedAt(episodio: Episode, minuto: number): number | null {
  const puntos = episodio.points;
  if (puntos.length < 2 || minuto < puntos[0].t || minuto > puntos[puntos.length - 1].t) return null;
  for (let indice = 1; indice < puntos.length; indice++) {
    if (minuto <= puntos[indice].t) {
      const anterior = puntos[indice - 1];
      const siguiente = puntos[indice];
      const fraccion = (minuto - anterior.t) / (siguiente.t - anterior.t || 1);
      return anterior.g + (siguiente.g - anterior.g) * fraccion;
    }
  }
  return null;
}

const formatearCantidad = (cantidad: number, decimales = 1): string => cantidad.toLocaleString('es-ES', { maximumFractionDigits: decimales });

/* ------------------------------------------------------------------ */
/* Patrones en varios días                                              */
/* ------------------------------------------------------------------ */

export interface PatternFinding {
  level: Level;
  text: string;
}

export function analyzePatterns(days: DayRecord[], ajustes: Settings, foods: Food[]): { findings: PatternFinding[]; daysUsed: number } {
  const findings: PatternFinding[] = [];
  const porComida = new Map<string, { name: string; early: number[]; late: number[]; hypos: number }>();
  let used = 0;

  for (const day of days) {
    const analisis = analyzeDay(day, ajustes, foods);
    if (!analisis.ready) continue;
    let counted = false;
    for (const episodio of analisis.episodes) {
      if (!episodio.deviations.length) continue;
      counted = true;
      const registro = porComida.get(episodio.mealId) ?? { name: episodio.name, early: [], late: [], hypos: 0 };
      for (const desviacion of episodio.deviations) {
        const minutosDesdeInicio = desviacion.t - episodio.t0;
        if (minutosDesdeInicio >= 60 && minutosDesdeInicio <= 180) registro.early.push(desviacion.dev);
        else if (minutosDesdeInicio > 180) registro.late.push(desviacion.dev);
      }
      porComida.set(episodio.mealId, registro);
    }
    // hipoglucemias medidas en la ventana de cada comida
    for (const episodio of analisis.episodes) {
      const registro = porComida.get(episodio.mealId);
      if (!registro) continue;
      const lows = analisis.measured.filter((punto) => punto.t > episodio.t0 && punto.t <= episodio.t0 + 300 && punto.g < 70).length;
      registro.hypos += lows > 0 ? 1 : 0;
    }
    if (counted) used++;
  }

  const median = (valores: number[]) => {
    const ordenados = [...valores].sort((primero, segundo) => primero - segundo);
    const cantidad = ordenados.length;
    return cantidad === 0 ? 0 : cantidad % 2 ? ordenados[(cantidad - 1) / 2] : (ordenados[cantidad / 2 - 1] + ordenados[cantidad / 2]) / 2;
  };

  for (const [, registro] of porComida) {
    for (const [label, desviaciones] of [['en las 1–3 h siguientes', registro.early], ['pasadas 3 h', registro.late]] as const) {
      if (desviaciones.length < 4) continue;
      const mediana = median(desviaciones);
      if (mediana >= 30) {
        findings.push({
          level: 'atencion',
          text: `${registro.name}: la glucemia ${label} suele quedar por encima de lo previsto (mediana +${Math.round(mediana)} mg/dL en ${desviaciones.length} lecturas). Si persiste, comentad con el equipo médico la ratio o el momento del bolo.`,
        });
      } else if (mediana <= -30) {
        findings.push({
          level: 'atencion',
          text: `${registro.name}: la glucemia ${label} suele quedar por debajo de lo previsto (mediana ${Math.round(mediana)} mg/dL en ${desviaciones.length} lecturas). Si persiste, comentadlo con el equipo médico (posible dosis o ratio algo altas).`,
        });
      }
    }
    if (registro.hypos >= 2) {
      findings.push({ level: 'alerta', text: `${registro.name}: ${registro.hypos} días con hipoglucemia en las 5 h siguientes en este periodo. Conviene revisarlo con el equipo médico.` });
    }
  }
  if (!findings.length) {
    findings.push({ level: 'ok', text: used ? 'No se observan patrones claros de desviación en este periodo.' : 'Aún no hay suficientes mediciones tras las comidas para detectar patrones.' });
  }
  return { findings, daysUsed: used };
}

/* ------------------------------------------------------------------ */
/* Corrección de hiperglucemia                                          */
/* ------------------------------------------------------------------ */

export interface CorrectionResult {
  diff: number;
  exact: number;
  units: number;
}

/** (glucemia real − objetivo) / factor de sensibilidad, redondeado a unidades enteras (nunca negativo). */
export function correctionUnits(current: number, target: number, factorSensibilidad: number): CorrectionResult {
  const diff = current - target;
  const exact = factorSensibilidad > 0 ? diff / factorSensibilidad : 0;
  return { diff, exact, units: Math.max(0, Math.round(exact)) };
}

/** Constante de la regla del factor de sensibilidad: FS = 1700 ÷ insulina diaria total. */
export const REGLA_FACTOR_SENSIBILIDAD = 1700;

/** Factor de sensibilidad (mg/dL que baja 1 U) = 1700 ÷ insulina diaria total (rápida + lenta). */
export function sensitivityFactor(dailyRapid: number, dailyLenta: number, rule: number = REGLA_FACTOR_SENSIBILIDAD): { total: number; isf: number } | null {
  const total = (dailyRapid || 0) + (dailyLenta || 0);
  if (!(total > 0) || !(rule > 0)) return null;
  return { total, isf: Math.round((rule / total) * 10) / 10 };
}

/** Ratio de hidratos orientativa por la "regla de 500" (gramos que cubre 1 U). */
export function carbRatioHint(total: number): number | null {
  return total > 0 ? Math.round((500 / total) * 10) / 10 : null;
}
