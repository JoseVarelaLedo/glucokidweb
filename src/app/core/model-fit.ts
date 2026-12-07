/**
 * Ajuste del modelo predictivo con las curvas reales del sensor.
 *
 * El modelo parte de dos números de Ajustes (factor de sensibilidad y relación raciones/unidades) que, si salen de reglas generales
 * (1700 ÷ dosis diaria, 500 ÷ dosis diaria) pueden estar lejos de cómo responde de verdad el niño, sobre todo con dosis diarias pequeñas.
 * Aquí se compara lo que el modelo habría previsto con lo que midió el sensor tras cada comida y se calculan dos factores:
 *
 *     G(t) − G0 ≈ a · (efecto de los hidratos) − b · (efecto de la insulina)
 *
 * `a` y `b` se estiman por mínimos cuadrados con dos salvaguardas: se tiran hacia 1 (con poca información manda lo configurado) y se
 * limitan a [0,25 ; 1,6]. Los valores atípicos pesan menos. Solo se activa si hay suficientes comidas con curva del sensor y si el ajuste
 * reduce de verdad el error. NO cambia Ajustes: solo corrige la previsión.
 */
import { Arrow, DayRecord, Food, Meal, Settings } from './models';
import { ARROW_RATE, MOMENTUM_TAU_MIN, ModelFit, NO_FIT, SLOTS, Slot, SlotFit, actividadesDelDia, actividadesQueAfectan, dayEvents, effectParts, fitKey, insulinaActivaEn, regresoresEjercicio, sanitizeModel, sensorPoints, slotOf, horaAMinutos } from './predict';
import { fitExercise } from './exercise-fit';

export const FIT_MIN_EPISODES = 5;
export const FIT_MIN_POINTS = 25;
export const FIT_MIN_GAIN = 0.03; // el error debe bajar al menos un 3 %
export const FIT_PRIOR_N = 6; // «observaciones» que pesa la configuración actual frente a los datos
export const SLOT_PRIOR_N = 8; // idem, para una franja frente al ajuste general
export const SLOT_MIN_EPISODES = 4;
export const FIT_LIMITS: [number, number] = [0.25, 1.6];
const GRID_STEP = 20;
const GRID_FIRST = 20;
const TOLERANCIA_SENSOR_MIN = 7; // la lectura del sensor debe estar a ≤ 7 min del instante

export interface Obs {
  ep: string; // comida a la que pertenece (para la validación cruzada)
  slot: Slot;
  x1: number; // efecto de los hidratos (mg/dL), sin ajustar
  x2: number; // −efecto de la insulina (mg/dL), sin ajustar
  y: number; // lo que cambió de verdad respecto al ancla, quitada la inercia de la flecha
  /** Solo en comidas con ejercicio: horas de actividad ya hechas y fracción acumulada del efecto posterior, sumadas, y por tipo. */
  z1?: number;
  z2?: number;
  tipos?: Record<string, { z1: number; z2: number }>;
  nombres?: Record<string, string>; // clave de tipo → nombre anotado
  actividades?: string[]; // ids `fecha|actividad` (para contar actividades distintas)
}

function nearest(puntos: Array<{ t: number; g: number }>, instante: number): number | null {
  let best: number | null = null;
  let mejorDistancia = TOLERANCIA_SENSOR_MIN + 0.001;
  for (const punto of puntos) {
    const distancia = Math.abs(punto.t - instante);
    if (distancia < mejorDistancia) {
      mejorDistancia = distancia;
      best = punto.g;
    }
  }
  return best;
}

/** Observaciones (una por instante de la cuadrícula con lectura del sensor) de todas las comidas con curva continua. */
export function collectObs(days: DayRecord[], ajustes: Settings, foods: Food[], conEjercicio = false): { obs: Obs[]; episodes: number } {
  const model = sanitizeModel(ajustes.model);
  const factorSensibilidad = ajustes.isf && ajustes.isf > 0 ? ajustes.isf : 0;
  const gramosPorRacion = ajustes.gramsPerRation > 0 ? ajustes.gramsPerRation : 10;
  const unidadesPorRacion = ajustes.unitsPerRation > 0 ? ajustes.unitsPerRation : 1;
  const gramosPorUnidad = gramosPorRacion / unidadesPorRacion;
  const observaciones: Obs[] = [];
  let episodes = 0;
  if (!factorSensibilidad) return { obs: observaciones, episodes };

  for (const day of days) {
    const puntosSensor = sensorPoints(day.sensor);
    if (puntosSensor.length < 20) continue;
    const eventos = dayEvents(day, ajustes, foods);
    const anchors = day.meals
      .filter((comida: Meal) => comida.kind === 'rapida')
      .map((comida) => ({ m: comida, t0: horaAMinutos(comida.before.time), g0: comida.before.value }))
      .filter((ancla): ancla is { m: Meal; t0: number; g0: number } => ancla.t0 !== null && ancla.g0 !== null && ancla.g0 !== undefined)
      .sort((primero, segundo) => primero.t0 - segundo.t0);

    for (let indice = 0; indice < anchors.length; indice++) {
      const { m: comida, t0: minutoAncla, g0: glucosaAncla } = anchors[indice];
      const minutoSiguienteAncla = indice + 1 < anchors.length ? anchors[indice + 1].t0 : Infinity;
      const horizon = Math.min(minutoAncla + model.diaMin, minutoSiguienteAncla);
      if (glucosaAncla < 70) continue;
      const hidratosDeLaComida = eventos.carbs.filter((eventoHidratos) => eventoHidratos.mealId === comida.injectionId || (eventoHidratos.t >= minutoAncla - 1 && eventoHidratos.t < horizon));
      const insulinaDeLaComida = eventos.insulin.filter((eventoInsulina) => eventoInsulina.t >= minutoAncla - 1 && eventoInsulina.t < horizon);
      if (!hidratosDeLaComida.length && !insulinaDeLaComida.length) continue;
      // datos que no se pueden interpretar: hidratos sin dosis anotada, ejercicio, comidas sin hora
      if (hidratosDeLaComida.length && !insulinaDeLaComida.length && comida.before.units == null) continue;
      if (eventos.issues.some((incidencia) => incidencia.mealId === comida.injectionId)) continue;
      // por defecto se descartan las comidas con ejercicio (ajuste de hidratos/insulina); con `conEjercicio` se recogen SOLO esas, para aprender su efecto
      const actividadesAfectan = actividadesQueAfectan(actividadesDelDia(day), minutoAncla, horizon);
      if (conEjercicio !== actividadesAfectan.length > 0) continue;
      if (insulinaActivaEn(eventos, minutoAncla, ajustes, minutoAncla - 1) > 2) continue; // mucha insulina de antes: demasiado confuso
      const rate = comida.before.arrow ? ARROW_RATE[comida.before.arrow as Arrow] : 0;
      const partesAncla = effectParts(eventos, minutoAncla, factorSensibilidad, gramosPorUnidad, model, horizon);
      let used = 0;
      for (let instante = minutoAncla + GRID_FIRST; instante <= horizon + 0.01; instante += GRID_STEP) {
        const glucosaSensor = nearest(puntosSensor, instante);
        if (glucosaSensor === null) continue;
        const partes = effectParts(eventos, instante, factorSensibilidad, gramosPorUnidad, model, horizon);
        const inercia = rate * MOMENTUM_TAU_MIN * (1 - Math.exp(-(instante - minutoAncla) / MOMENTUM_TAU_MIN));
        const observacion: Obs = { ep: `${day.date}|${comida.injectionId}`, slot: slotOf(minutoAncla), x1: partes.c - partesAncla.c, x2: -(partes.i - partesAncla.i), y: glucosaSensor - glucosaAncla - inercia };
        if (conEjercicio) {
          observacion.z1 = 0;
          observacion.z2 = 0;
          observacion.tipos = {};
          observacion.nombres = {};
          observacion.actividades = actividadesAfectan.map((actividad) => `${day.date}|${actividad.id}`);
          for (const actividad of actividadesAfectan) {
            const ahora = regresoresEjercicio(actividad, instante);
            const antes = regresoresEjercicio(actividad, minutoAncla);
            const durante = ahora.durante - antes.durante;
            const despues = ahora.despues - antes.despues;
            observacion.z1 += durante;
            observacion.z2 += despues;
            observacion.nombres[actividad.clave] = actividad.tipo;
            const acumulado = observacion.tipos[actividad.clave] ?? { z1: 0, z2: 0 };
            observacion.tipos[actividad.clave] = { z1: acumulado.z1 + durante, z2: acumulado.z2 + despues };
          }
        }
        observaciones.push(observacion);
        used++;
      }
      if (used >= 3) episodes++;
      else observaciones.length -= used;
    }
  }
  return { obs: observaciones, episodes };
}

function rmse(observaciones: Obs[], factorHidratos: number, factorInsulina: number): number {
  if (!observaciones.length) return 0;
  let sumaCuadrados = 0;
  for (const observacion of observaciones) sumaCuadrados += (observacion.y - (factorHidratos * observacion.x1 + factorInsulina * observacion.x2)) ** 2;
  return Math.sqrt(sumaCuadrados / observaciones.length);
}

/** Mínimos cuadrados con pesos de Huber y atracción hacia `center` (por defecto, la configuración de Ajustes: 1, 1). */
export function solve(observaciones: Obs[], center: { a: number; b: number } = { a: 1, b: 1 }, observacionesPrevias: number = FIT_PRIOR_N): { a: number; b: number } {
  const cantidad = observaciones.length;
  if (!cantidad) return { ...center };
  const mediaCuadradoHidratos = observaciones.reduce((acumulado, observacion) => acumulado + observacion.x1 * observacion.x1, 0) / cantidad;
  const mediaCuadradoInsulina = observaciones.reduce((acumulado, observacion) => acumulado + observacion.x2 * observacion.x2, 0) / cantidad;
  const priorHidratos = observacionesPrevias * mediaCuadradoHidratos;
  const priorInsulina = observacionesPrevias * mediaCuadradoInsulina;
  let factorHidratos = center.a;
  let factorInsulina = center.b;
  for (let iteracion = 0; iteracion < 4; iteracion++) {
    let sumaHidratosHidratos = priorHidratos;
    let sumaInsulinaInsulina = priorInsulina;
    let sumaHidratosInsulina = 0;
    let sumaHidratosCambio = priorHidratos * center.a;
    let sumaInsulinaCambio = priorInsulina * center.b;
    for (const observacion of observaciones) {
      const residuo = Math.abs(observacion.y - (factorHidratos * observacion.x1 + factorInsulina * observacion.x2));
      const peso = residuo > 40 ? 40 / residuo : 1;
      sumaHidratosHidratos += peso * observacion.x1 * observacion.x1;
      sumaInsulinaInsulina += peso * observacion.x2 * observacion.x2;
      sumaHidratosInsulina += peso * observacion.x1 * observacion.x2;
      sumaHidratosCambio += peso * observacion.x1 * observacion.y;
      sumaInsulinaCambio += peso * observacion.x2 * observacion.y;
    }
    const determinante = sumaHidratosHidratos * sumaInsulinaInsulina - sumaHidratosInsulina * sumaHidratosInsulina;
    if (!(Math.abs(determinante) > 1e-9)) break;
    factorHidratos = (sumaHidratosCambio * sumaInsulinaInsulina - sumaHidratosInsulina * sumaInsulinaCambio) / determinante;
    factorInsulina = (sumaHidratosHidratos * sumaInsulinaCambio - sumaHidratosInsulina * sumaHidratosCambio) / determinante;
    factorHidratos = Math.min(FIT_LIMITS[1], Math.max(FIT_LIMITS[0], factorHidratos));
    factorInsulina = Math.min(FIT_LIMITS[1], Math.max(FIT_LIMITS[0], factorInsulina));
  }
  return { a: factorHidratos, b: factorInsulina };
}

/** Error (RMSE) de validación cruzada «dejando una comida fuera»: se ajusta sin ella y se mide en ella. */
export function cvRmse(observaciones: Obs[], center: { a: number; b: number }, observacionesPrevias: number): number {
  if (!observaciones.length) return 0;
  const idsEpisodios = [...new Set(observaciones.map((observacion) => observacion.ep))];
  let sumaCuadrados = 0;
  for (const idEpisodio of idsEpisodios) {
    const train = observaciones.filter((observacion) => observacion.ep !== idEpisodio);
    const { a: factorHidratos, b: factorInsulina } = solve(train, center, observacionesPrevias);
    for (const observacion of observaciones) if (observacion.ep === idEpisodio) sumaCuadrados += (observacion.y - (factorHidratos * observacion.x1 + factorInsulina * observacion.x2)) ** 2;
  }
  return Math.sqrt(sumaCuadrados / observaciones.length);
}

const redondearADosDecimales = (valor: number): number => Math.round(valor * 100) / 100;

export function fitModel(days: DayRecord[], ajustes: Settings, foods: Food[]): ModelFit {
  const key = fitKey(ajustes);
  const { obs: observaciones, episodes } = collectObs(days, ajustes, foods);
  if (episodes < FIT_MIN_EPISODES || observaciones.length < FIT_MIN_POINTS) {
    // sin ajuste de hidratos/insulina (a = b = 1) el ejercicio se puede aprender igualmente
    const sinAjuste: ModelFit = { ...NO_FIT, key, episodes, points: observaciones.length, slots: {} };
    return { ...sinAjuste, exercise: fitExercise(collectObs(days, ajustes, foods, true).obs, sinAjuste) };
  }

  // 1) ajuste general
  const ajusteGeneral = solve(observaciones);
  const before = rmse(observaciones, 1, 1);
  const errorValidacionCruzada = cvRmse(observaciones, { a: 1, b: 1 }, FIT_PRIOR_N);
  const active = before > 0 && 1 - errorValidacionCruzada / before >= FIT_MIN_GAIN;
  const factorHidratosGeneral = active ? ajusteGeneral.a : 1;
  const factorInsulinaGeneral = active ? ajusteGeneral.b : 1;

  // 2) ajuste por franja del día, atraído hacia el general; solo si mejora al general en validación cruzada
  const slots: Partial<Record<Slot, SlotFit>> = {};
  for (const franja of SLOTS) {
    const observacionesFranja = observaciones.filter((observacion) => observacion.slot === franja.id);
    const episodiosFranja = new Set(observacionesFranja.map((observacion) => observacion.ep)).size;
    if (episodiosFranja < SLOT_MIN_EPISODES) {
      slots[franja.id] = { active: false, a: redondearADosDecimales(factorHidratosGeneral), b: redondearADosDecimales(factorInsulinaGeneral), episodes: episodiosFranja, points: observacionesFranja.length, rmseBefore: null, rmseAfter: null };
      continue;
    }
    const base = rmse(observacionesFranja, factorHidratosGeneral, factorInsulinaGeneral);
    const errorCruzadoFranja = cvRmse(observacionesFranja, { a: factorHidratosGeneral, b: factorInsulinaGeneral }, SLOT_PRIOR_N);
    const ajusteFranja = solve(observacionesFranja, { a: factorHidratosGeneral, b: factorInsulinaGeneral }, SLOT_PRIOR_N);
    slots[franja.id] = {
      active: base > 0 && 1 - errorCruzadoFranja / base >= FIT_MIN_GAIN,
      a: redondearADosDecimales(ajusteFranja.a),
      b: redondearADosDecimales(ajusteFranja.b),
      episodes: episodiosFranja,
      points: observacionesFranja.length,
      rmseBefore: Math.round(base),
      rmseAfter: Math.round(errorCruzadoFranja),
    };
  }
  const resultado: ModelFit = { active, a: redondearADosDecimales(ajusteGeneral.a), b: redondearADosDecimales(ajusteGeneral.b), episodes, points: observaciones.length, key, rmseBefore: Math.round(before), rmseAfter: Math.round(errorValidacionCruzada), slots };
  return { ...resultado, exercise: fitExercise(collectObs(days, ajustes, foods, true).obs, resultado) };
}
