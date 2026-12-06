/**
 * Sugerencia (solo informativa) de la hora a la que empezar a comer tras inyectar la rápida.
 *
 * Se parte de lo que se sabe en el momento de la inyección: la glucemia y su flecha, la insulina de la comida que se acaba de poner, la insulina aún
 * activa de dosis anteriores (cuánto hace de la última), los hidratos de la comida anterior que aún se absorben (cuánto hace de ella) y las raciones de esta comida.
 * Con el modelo ya ajustado a las curvas del sensor de este niño (ver `model-fit.ts`) se simula la glucemia para cada espera posible (0, 5, 10… min)
 * y se propone la que deja la curva prevista más tiempo dentro de rango, penalizando más las bajadas que las subidas.
 *
 * Lo aprendido es: el ajuste del modelo por franjas del día (sensibilidad), la espera máxima que esta familia usa de verdad (nunca se propone una espera
 * mucho mayor que la habitual) y, como contraste, lo que ha pasado en las comidas con espera frente a las comidas sin ella.
 * Solo se ofrece cuando hay datos suficientes (ver `waitGate`). No cambia ninguna dosis ni ningún cálculo.
 */
import { Arrow, DayRecord, Food, Meal, Settings } from './models';
import { ModelFit, analyzeDay, carbAbsorbed, dayEvents, formatearHora, insulinaActivaEn, planCarbs, sensorPoints, horaAMinutos } from './predict';

export const WAIT_STEP = 5;
export const WAIT_MAX = 30; // min: tope absoluto de lo que se sugiere
export const WAIT_DEFAULT_CAP = 20; // min: tope mientras no hay suficientes esperas anotadas
export const WAIT_MIN_EPISODES = 20; // comidas con curva del sensor con las que se ha ajustado el modelo
export const WAIT_HORIZON = 240; // min de curva que se valoran
const CAP_MIN_SAMPLES = 5;
const EVIDENCE_MIN = 6; // comidas por grupo para contrastar
const EVIDENCE_SPLIT = 10; // min: «con espera» frente a «sin espera»
const HIGH = 180;
const LOW_SOFT = 80;
const LOW_HARD = 70;

const ARROW: Record<Arrow, string> = { up: '↑', upRight: '↗', flat: '→', downRight: '↘', down: '↓' };

export interface WaitStats {
  /** Espera máxima que se sugiere (min), aprendida de las esperas anotadas. */
  cap: number;
  /** Comidas con espera anotada. */
  n: number;
  /** Contraste con lo ocurrido en las comidas del historial (null si no hay datos para compararlo). */
  evidence: string | null;
}

export type WaitAdvice =
  | { ok: true; wait: number; foodAt: string; head: string; detail: string; evidence: string | null }
  | { ok: false; reason: string };

const median = (valores: number[]): number => {
  const ordenados = [...valores].sort((primero, segundo) => primero - segundo);
  const cantidad = ordenados.length;
  return cantidad === 0 ? 0 : cantidad % 2 ? ordenados[(cantidad - 1) / 2] : (ordenados[cantidad / 2 - 1] + ordenados[cantidad / 2]) / 2;
};

const formatearNumero = (numero: number, decimales = 1): string => numero.toLocaleString('es-ES', { maximumFractionDigits: decimales });

function formatearDuracion(min: number): string {
  const minutosRedondeados = Math.round(min);
  if (minutosRedondeados < 60) return `${minutosRedondeados} min`;
  const horas = Math.floor(minutosRedondeados / 60);
  return minutosRedondeados % 60 ? `${horas} h ${minutosRedondeados % 60} min` : `${horas} h`;
}

/** Esperas reales (min entre la inyección y el inicio de la comida) y lo que subió la glucemia después, según el sensor. */
export function waitStats(days: DayRecord[]): WaitStats {
  const waits: number[] = [];
  const noWait: number[] = [];
  const withWait: number[] = [];
  for (const day of days) {
    const puntosSensor = sensorPoints(day.sensor);
    for (const comida of day.meals) {
      if (comida.kind !== 'rapida' || (comida.before.units ?? 0) <= 0) continue;
      const minutoInyeccion = horaAMinutos(comida.before.time);
      const minutoComida = horaAMinutos(comida.foodTime);
      if (minutoInyeccion === null || minutoComida === null) continue;
      const esperaReal = minutoComida - minutoInyeccion;
      if (esperaReal < 0 || esperaReal > 60) continue;
      waits.push(esperaReal);
      const glucosaInicial = comida.before.value;
      if (glucosaInicial === null || glucosaInicial === undefined || puntosSensor.length < 20) continue;
      const ventana = puntosSensor.filter((punto) => punto.t >= minutoInyeccion + 30 && punto.t <= minutoInyeccion + 180);
      if (ventana.length < 12) continue;
      const rise = Math.max(...ventana.map((punto) => punto.g)) - glucosaInicial;
      (esperaReal >= EVIDENCE_SPLIT ? withWait : noWait).push(rise);
    }
  }
  let tope = WAIT_DEFAULT_CAP;
  if (waits.length >= CAP_MIN_SAMPLES) {
    const esperasOrdenadas = [...waits].sort((primero, segundo) => primero - segundo);
    const percentil90 = esperasOrdenadas[Math.min(esperasOrdenadas.length - 1, Math.floor(0.9 * esperasOrdenadas.length))];
    tope = Math.min(WAIT_MAX, Math.max(10, Math.round(percentil90 / WAIT_STEP) * WAIT_STEP));
  }
  let evidence: string | null = null;
  if (noWait.length >= EVIDENCE_MIN && withWait.length >= EVIDENCE_MIN) {
    const medianaSinEspera = median(noWait);
    const medianaConEspera = median(withWait);
    evidence =
      `En vuestras comidas, tras inyectar la glucemia subió una mediana de ${formatearNumero(medianaConEspera, 0)} mg/dL cuando se esperó ${EVIDENCE_SPLIT} min o más (${withWait.length} comidas) ` +
      `y de ${formatearNumero(medianaSinEspera, 0)} mg/dL cuando se esperó menos (${noWait.length} comidas). Es solo una comparación: influyen también la glucemia de partida, la comida y la dosis.`;
  }
  return { cap: tope, n: waits.length, evidence };
}

/** ¿Hay datos suficientes para sugerir? (modelo ajustado con suficientes comidas y previsión evaluada con un error razonable). */
export function waitGate(fit: ModelFit, bands: { ready: boolean; wide: boolean; have: number; needed: number } | null): { ok: boolean; why: string } {
  const miss: string[] = [];
  if (!fit.active || fit.episodes < WAIT_MIN_EPISODES) miss.push(`comidas con curva del sensor con las que se ha ajustado el modelo: ${fit.episodes} de ${WAIT_MIN_EPISODES}`);
  if (!bands || !bands.ready) miss.push(`comparaciones previsto-real: ${bands?.have ?? 0} de ${bands?.needed ?? 20}`);
  else if (bands.wide) miss.push('la previsión todavía es poco fiable (margen de error muy ancho)');
  return { ok: miss.length === 0, why: miss.join('; ') };
}

/** Puntuación de una curva (menor es mejor): mg/dL·h fuera de rango, contando más las bajadas que las subidas. */
function risk(points: Array<{ t: number; g: number }>, minutoInicio: number): number {
  let puntuacion = 0;
  for (const punto of points) {
    if (punto.t - minutoInicio > WAIT_HORIZON) break;
    puntuacion += Math.max(0, punto.g - HIGH) + 3 * Math.max(0, LOW_SOFT - punto.g) + 6 * Math.max(0, LOW_HARD - punto.g);
  }
  return (puntuacion * 5) / 60;
}

export function adviseWait(day: DayRecord, meal: Meal, ajustes: Settings, foods: Food[], fit: ModelFit, stats: WaitStats): WaitAdvice {
  const minutoInyeccion = horaAMinutos(meal.before.time);
  const glucosaInicial = meal.before.value;
  const units = meal.before.units ?? 0;
  if (meal.kind !== 'rapida' || minutoInyeccion === null || glucosaInicial === null || glucosaInicial === undefined || units <= 0) return { ok: false, reason: 'faltan la hora, la glucemia o la dosis de esta comida' };
  if (glucosaInicial < 70) return { ok: false, reason: `la glucemia es ${Math.round(glucosaInicial)} mg/dL (hipoglucemia): sigue el protocolo de vuestro equipo médico; no se sugiere hora` };

  // hidratos de la comida: los anotados o, si todavía no hay, las raciones previstas en Ajustes
  const hasItems = meal.items.some((alimento) => alimento.name?.trim() && typeof alimento.rations === 'number' && alimento.rations > 0);
  let usedPlan = false;
  let base: DayRecord = day;
  if (!hasItems) {
    const planned = planCarbs(ajustes.injections.find((inyeccion) => inyeccion.id === meal.injectionId)?.plan);
    if (!(planned > 0)) return { ok: false, reason: 'no hay raciones de hidratos anotadas ni previstas para esta comida' };
    usedPlan = true;
    const item = { id: 'wait-plan', name: 'Raciones previstas', quantity: '', rations: planned };
    base = { ...day, meals: day.meals.map((comidaDia) => (comidaDia === meal ? { ...comidaDia, items: [item] } : comidaDia)) } as DayRecord;
  }
  const mealOf = (dia: DayRecord): Meal => dia.meals.find((comidaDia) => comidaDia.injectionId === meal.injectionId) as Meal;

  // contexto: insulina activa y comida anterior
  const eventos = dayEvents(base, ajustes, foods);
  const insulinaActiva = insulinaActivaEn(eventos, minutoInyeccion, ajustes, minutoInyeccion);
  const prevIns = eventos.insulin.filter((eventoInsulina) => eventoInsulina.t < minutoInyeccion).reduce((acumulado, eventoInsulina) => Math.max(acumulado, eventoInsulina.t), -1);
  const prevMeals = eventos.carbs.filter((eventoHidratos) => eventoHidratos.mealId !== meal.injectionId && eventoHidratos.t < minutoInyeccion);
  const hidratosPendientes = prevMeals.reduce((acumulado, eventoHidratos) => acumulado + eventoHidratos.grams * (1 - carbAbsorbed(minutoInyeccion - eventoHidratos.t, eventoHidratos.durationMin)), 0);
  const prevMeal = prevMeals.reduce((acumulado, eventoHidratos) => Math.max(acumulado, eventoHidratos.t), -1);
  const arrow = meal.before.arrow;

  const curve = (esperaMin: number): Array<{ t: number; g: number }> | null => {
    const clone: DayRecord = { ...base, meals: base.meals.map((comidaDia) => (comidaDia.injectionId === meal.injectionId ? { ...comidaDia, foodTime: formatearHora(minutoInyeccion + esperaMin) } : comidaDia)) };
    const episodio = analyzeDay(clone, ajustes, foods, fit, null).episodes.find((episodioDia) => episodioDia.mealId === meal.injectionId);
    return episodio && episodio.points.length > 1 ? episodio.points : null;
  };
  void mealOf;

  // reglas de seguridad: con la glucemia baja o bajando no se espera
  const falling = arrow === 'down' || arrow === 'downRight';
  const rule = glucosaInicial < 90 || (falling && glucosaInicial < 150);
  let wait = 0;
  let picoSinEspera: number | null = null;
  let picoConEspera: number | null = null;
  let minimoConEspera: number | null = null;
  const tope = Math.min(WAIT_MAX, stats.cap);
  if (!rule) {
    const results: Array<{ w: number; r: number; pts: Array<{ t: number; g: number }> }> = [];
    for (let espera = 0; espera <= tope; espera += WAIT_STEP) {
      const puntos = curve(espera);
      if (!puntos) return { ok: false, reason: 'con los datos anotados el modelo no da una previsión creíble para esta comida (revisa dosis, raciones y horas)' };
      results.push({ w: espera, r: risk(puntos, minutoInyeccion), pts: puntos });
    }
    const best = Math.min(...results.map((resultado) => resultado.r));
    const pick = results.find((resultado) => resultado.r <= best * 1.03 + 0.5) ?? results[0]; // a igualdad, la espera más corta
    wait = pick.w;
    const peak = (puntos: Array<{ t: number; g: number }>) => Math.max(...puntos.filter((punto) => punto.t - minutoInyeccion <= WAIT_HORIZON).map((punto) => punto.g));
    const minimo = (puntos: Array<{ t: number; g: number }>) => Math.min(...puntos.filter((punto) => punto.t - minutoInyeccion <= WAIT_HORIZON).map((punto) => punto.g));
    picoSinEspera = peak(results[0].pts);
    picoConEspera = peak(pick.pts);
    minimoConEspera = minimo(pick.pts);
  }

  const foodAt = formatearHora(minutoInyeccion + wait);
  const head =
    `De acuerdo a los datos aprendidos, la hora recomendada para empezar a comer es ${foodAt} ` +
    (wait === 0 ? '(ahora, justo al inyectar).' : `(una espera de ${wait} min tras inyectar a las ${formatearHora(minutoInyeccion)}).`);

  const parts: string[] = [`glucemia ${Math.round(glucosaInicial)} mg/dL${arrow ? ' ' + ARROW[arrow] : ''}`];
  parts.push(insulinaActiva >= 0.1 ? `≈ ${formatearNumero(insulinaActiva)} U de rápida aún activas (la última dosis, hace ${formatearDuracion(minutoInyeccion - prevIns)})` : 'sin insulina rápida previa activa');
  parts.push(hidratosPendientes >= 5 ? `≈ ${Math.round(hidratosPendientes)} g de la comida anterior sin absorber (hace ${formatearDuracion(minutoInyeccion - prevMeal)})` : 'sin hidratos pendientes de la comida anterior');
  parts.push(usedPlan ? 'las raciones previstas en Ajustes (aún no hay raciones anotadas)' : 'las raciones anotadas');
  let detail = `Se ha tenido en cuenta: ${parts.join('; ')}. `;
  if (rule) detail += 'Con la glucemia baja o bajando conviene no esperar.';
  else if (wait > 0 && picoSinEspera !== null && picoConEspera !== null && minimoConEspera !== null)
    detail += `Según el modelo, empezando a comer ya el pico sería ≈ ${Math.round(picoSinEspera)} mg/dL y con esa espera ≈ ${Math.round(picoConEspera)} mg/dL, sin bajar de ≈ ${Math.round(minimoConEspera)} mg/dL.`;
  else if (picoConEspera !== null && minimoConEspera !== null) detail += `Según el modelo, esperar no mejora la curva prevista (pico ≈ ${Math.round(picoConEspera)} mg/dL, mínimo ≈ ${Math.round(minimoConEspera)} mg/dL).`;
  return { ok: true, wait, foodAt, head, detail, evidence: stats.evidence };
}
