/**
 * Corrección aprendida con TensorFlow.js (OPCIONAL, desactivada por defecto).
 *
 * Qué hace: una red neuronal muy pequeña aprende el ERROR que sigue cometiendo el modelo fisiológico (con su ajuste por franjas) respecto al sensor
 * del propio niño, y lo suma a la curva prevista. No sustituye al modelo, no toca Ajustes ni la calculadora, y su efecto está limitado a ±MAX_CORR mg/dL.
 *
 * Cómo se protege:
 *  - Solo se ofrece cuando hay datos suficientes (ver `readiness`).
 *  - Se entrena en el dispositivo (los datos no salen de él) y se valida con las comidas MÁS RECIENTES, que no ha visto al entrenar.
 *    Solo se usa si en esa validación mejora al modelo base al menos un `AI_MIN_GAIN`; si no, queda en «no mejora» y no se aplica.
 *  - TensorFlow.js se descarga solo cuando se activa (carga diferida), para no cargar la aplicación.
 * Es informativo: no sustituye al sensor, a la medición ni al equipo médico.
 */
// Se usan los paquetes sueltos (core + layers + backend CPU) y NO `@tensorflow/tfjs`: éste arrastra `tfjs-data` → `string_decoder` → `safe-buffer`,
// que necesita el módulo `buffer` de Node y rompe la compilación para el navegador.
import type * as CORE from '@tensorflow/tfjs-core';
import type * as LAYERS from '@tensorflow/tfjs-layers';
import { DayRecord, Food, Settings } from './models';
import { ModelFit, ResidualCtx, ResidualHook, SLOTS, Slot, analyzeDay, sensorPoints, slotOf } from './predict';

export const MAX_CORR = 40; // mg/dL: tope de lo que la red puede mover la curva
export const AI_MIN_EPISODES = 45;
export const AI_MIN_DAYS = 14;
export const AI_MIN_SAMPLES = 450;
export const AI_SLOT_MIN = 12; // comidas por franja para contarla
export const AI_MIN_SLOTS = 2;
export const AI_MIN_BASE_RMSE = 12; // si el modelo ya acierta mejor que esto, no hay nada que aprender
export const AI_MIN_GAIN = 0.05;
const GRID_FIRST = 20;
const GRID_STEP = 20;
const TOLERANCIA_SENSOR_MIN = 7;
export const N_FEATURES = 10;

export interface Sample {
  ep: string;
  date: string;
  x: number[];
  y: number; // sensor − previsión del modelo (mg/dL)
}

export interface Dataset {
  samples: Sample[];
  episodes: number;
  days: number;
  bySlot: Record<Slot, number>;
  baseRmse: number;
}

/** Variables de entrada de la red para un instante `h` (min desde el inicio) con previsión base `delta` (mg/dL sobre la glucemia inicial). */
export function features(contexto: ResidualCtx, minutosDesdeInicio: number, delta: number): number[] {
  const angulo = (2 * Math.PI * contexto.hour) / 24;
  return [minutosDesdeInicio / 300, contexto.g0 / 200, contexto.rate / 2.5, Math.sin(angulo), Math.cos(angulo), contexto.carbG / 100, contexto.units / 10, contexto.iob / 5, delta / 100, contexto.fat ? 1 : 0];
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

/** Muestras (previsión del modelo vs sensor) de todas las comidas con curva continua completa, sin ejercicio ni datos dudosos. */
export function buildDataset(days: DayRecord[], ajustes: Settings, foods: Food[], fit: ModelFit): Dataset {
  const samples: Sample[] = [];
  const dates = new Set<string>();
  const idsEpisodios = new Set<string>();
  const episodiosPorFranja: Record<Slot, Set<string>> = { manana: new Set(), mediodia: new Set(), noche: new Set() };
  const sorted = [...days].sort((primero, segundo) => primero.date.localeCompare(segundo.date));
  for (const day of sorted) {
    const puntosSensor = sensorPoints(day.sensor);
    if (puntosSensor.length < 20) continue;
    const analisis = analyzeDay(day, ajustes, foods, fit, null);
    for (const episodio of analisis.episodes) {
      if (episodio.points.length < 4 || !episodio.ctx || episodio.nowT !== undefined || episodio.confidence === 'baja') continue;
      if (episodio.recs.some((recomendacion) => recomendacion.code === 'ejercicio' || recomendacion.code === 'sin-dosis')) continue;
      const idEpisodio = `${day.date}|${episodio.mealId}`;
      let used = 0;
      for (const punto of episodio.points) {
        const minutosDesdeInicio = punto.t - episodio.t0;
        if (minutosDesdeInicio < GRID_FIRST || (minutosDesdeInicio - GRID_FIRST) % GRID_STEP !== 0) continue;
        const glucosaSensor = nearest(puntosSensor, punto.t);
        if (glucosaSensor === null) continue;
        samples.push({ ep: idEpisodio, date: day.date, x: features(episodio.ctx, minutosDesdeInicio, punto.g - episodio.g0), y: glucosaSensor - punto.g });
        used++;
      }
      if (used >= 3) {
        idsEpisodios.add(idEpisodio);
        dates.add(day.date);
        episodiosPorFranja[slotOf(episodio.t0)].add(idEpisodio);
      } else samples.length -= used;
    }
  }
  const baseRmse = samples.length ? Math.sqrt(samples.reduce((acumulado, muestra) => acumulado + muestra.y * muestra.y, 0) / samples.length) : 0;
  return {
    samples,
    episodes: idsEpisodios.size,
    days: dates.size,
    bySlot: { manana: episodiosPorFranja.manana.size, mediodia: episodiosPorFranja.mediodia.size, noche: episodiosPorFranja.noche.size },
    baseRmse,
  };
}

export interface Readiness {
  ready: boolean;
  episodes: number;
  days: number;
  samples: number;
  baseRmse: number;
  /** Lo que aún falta, en palabras. */
  missing: string[];
}

export function readiness(conjuntoDatos: Dataset): Readiness {
  const missing: string[] = [];
  const slotsOk = SLOTS.filter((franja) => conjuntoDatos.bySlot[franja.id] >= AI_SLOT_MIN).length;
  if (conjuntoDatos.episodes < AI_MIN_EPISODES) missing.push(`comidas con curva del sensor: ${conjuntoDatos.episodes} de ${AI_MIN_EPISODES}`);
  if (conjuntoDatos.days < AI_MIN_DAYS) missing.push(`días distintos: ${conjuntoDatos.days} de ${AI_MIN_DAYS}`);
  if (conjuntoDatos.samples.length < AI_MIN_SAMPLES) missing.push(`comparaciones previsto-real: ${conjuntoDatos.samples.length} de ${AI_MIN_SAMPLES}`);
  if (slotsOk < AI_MIN_SLOTS) missing.push(`franjas del día con al menos ${AI_SLOT_MIN} comidas: ${slotsOk} de ${AI_MIN_SLOTS}`);
  const learnable = conjuntoDatos.baseRmse >= AI_MIN_BASE_RMSE;
  const enough = !missing.length;
  if (enough && !learnable) missing.push(`el modelo ya acierta bien (error medio ${Math.round(conjuntoDatos.baseRmse)} mg/dL): no hay mucho que aprender`);
  return { ready: enough && learnable, episodes: conjuntoDatos.episodes, days: conjuntoDatos.days, samples: conjuntoDatos.samples.length, baseRmse: conjuntoDatos.baseRmse, missing };
}

export interface TrainResult {
  useful: boolean;
  samples: number;
  episodes: number;
  valBase: number; // error del modelo base en las comidas de validación
  valModel: number; // error con la corrección
  hook: ResidualHook | null;
  dispose: () => void;
}

const acotarSimetrico = (valor: number, limite: number): number => Math.max(-limite, Math.min(limite, valor));

/** Entrena la red (carga TensorFlow.js la primera vez). Las comidas más recientes (25 %) se reservan para validar. */
export async function trainResidual(conjuntoDatos: Dataset, progress?: (mensaje: string) => void): Promise<TrainResult> {
  progress?.('Cargando TensorFlow.js…');
  const [tensorflowNucleo, tensorflowCapas] = await Promise.all([import('@tensorflow/tfjs-core'), import('@tensorflow/tfjs-layers'), import('@tensorflow/tfjs-backend-cpu')]);
  await tensorflowNucleo.setBackend('cpu'); // un modelo diminuto: la CPU basta y evita crear contextos gráficos
  await tensorflowNucleo.ready();

  const order: string[] = [];
  for (const muestra of conjuntoDatos.samples) if (!order.includes(muestra.ep)) order.push(muestra.ep); // ya están en orden de fecha
  const cantidadValidacion = Math.max(8, Math.round(order.length * 0.25));
  const idsValidacion = new Set(order.slice(-cantidadValidacion));
  const muestrasEntrenamiento = conjuntoDatos.samples.filter((muestra) => !idsValidacion.has(muestra.ep));
  const muestrasValidacion = conjuntoDatos.samples.filter((muestra) => idsValidacion.has(muestra.ep));
  const resultado: TrainResult = { useful: false, samples: conjuntoDatos.samples.length, episodes: order.length, valBase: 0, valModel: 0, hook: null, dispose: () => undefined };
  if (muestrasEntrenamiento.length < 100 || muestrasValidacion.length < 40) return resultado;

  const build = (): LAYERS.Sequential => {
    const modelo = tensorflowCapas.sequential();
    modelo.add(tensorflowCapas.layers.dense({ units: 12, activation: 'relu', inputShape: [N_FEATURES], kernelRegularizer: tensorflowCapas.regularizers.l2({ l2: 0.01 }) }));
    modelo.add(tensorflowCapas.layers.dense({ units: 6, activation: 'relu', kernelRegularizer: tensorflowCapas.regularizers.l2({ l2: 0.01 }) }));
    modelo.add(tensorflowCapas.layers.dense({ units: 1 }));
    modelo.compile({ optimizer: tensorflowNucleo.train.adam(0.01), loss: 'meanSquaredError' });
    return modelo;
  };
  const convertirATensores = (muestras: Sample[]) => ({ x: tensorflowNucleo.tensor2d(muestras.map((muestra) => muestra.x)), y: tensorflowNucleo.tensor2d(muestras.map((muestra) => [acotarSimetrico(muestra.y, 120) / MAX_CORR])) });
  const predict = (modelo: LAYERS.Sequential, muestras: Sample[]): number[] =>
    tensorflowNucleo.tidy(() => Array.from((modelo.predict(tensorflowNucleo.tensor2d(muestras.map((muestra) => muestra.x))) as CORE.Tensor).dataSync()).map((valor) => acotarSimetrico(valor * MAX_CORR, MAX_CORR)));
  const rmseOf = (muestras: Sample[], correcciones: number[]): number => Math.sqrt(muestras.reduce((acumulado, muestra, indice) => acumulado + (muestra.y - correcciones[indice]) ** 2, 0) / muestras.length);

  progress?.('Entrenando con las comidas anteriores…');
  const tensoresEntrenamiento = convertirATensores(muestrasEntrenamiento);
  const tensoresValidacion = convertirATensores(muestrasValidacion);
  const modeloValidacion = build();
  const historial = await modeloValidacion.fit(tensoresEntrenamiento.x, tensoresEntrenamiento.y, {
    epochs: 150,
    batchSize: 32,
    shuffle: true,
    validationData: [tensoresValidacion.x, tensoresValidacion.y],
    verbose: 0,
    callbacks: [tensorflowCapas.callbacks.earlyStopping({ monitor: 'val_loss', patience: 12 })],
  });
  const bestEpochs = Math.max(10, historial.epoch.length - 12);
  resultado.valBase = rmseOf(muestrasValidacion, muestrasValidacion.map(() => 0));
  resultado.valModel = rmseOf(muestrasValidacion, predict(modeloValidacion, muestrasValidacion));
  tensoresEntrenamiento.x.dispose(); tensoresEntrenamiento.y.dispose(); tensoresValidacion.x.dispose(); tensoresValidacion.y.dispose();
  modeloValidacion.dispose();
  resultado.useful = resultado.valBase > 0 && 1 - resultado.valModel / resultado.valBase >= AI_MIN_GAIN;
  if (!resultado.useful) return resultado;

  // validada: se reentrena con todas las comidas, el mismo número de épocas
  progress?.('Reentrenando con todos los datos…');
  const all = convertirATensores(conjuntoDatos.samples);
  const model = build();
  await model.fit(all.x, all.y, { epochs: bestEpochs, batchSize: 32, shuffle: true, verbose: 0 });
  all.x.dispose(); all.y.dispose();
  resultado.hook = (contexto, horizontesMin, deltas) => {
    if (!horizontesMin.length) return [];
    const entradas = horizontesMin.map((minutosDesdeInicio, indice) => features(contexto, minutosDesdeInicio, deltas[indice]));
    return tensorflowNucleo.tidy(() => {
      const raw = Array.from((model.predict(tensorflowNucleo.tensor2d(entradas)) as CORE.Tensor).dataSync());
      // en el ancla (h = 0) la corrección es cero y entra poco a poco (la glucemia inicial es una medición)
      return raw.map((valor, indice) => acotarSimetrico(valor * MAX_CORR, MAX_CORR) * Math.min(1, horizontesMin[indice] / 30));
    });
  };
  resultado.dispose = () => model.dispose();
  return resultado;
}
