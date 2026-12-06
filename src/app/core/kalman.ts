/**
 * Filtro de Kalman del ERROR de la previsión.
 *
 * Se parte de la previsión del modelo, G_modelo(t), y se estima en tiempo real cuánto se aparta la glucemia real de ella:
 *
 *     G_real(t) ≈ G_modelo(t) + e(t)
 *
 * El estado es (e, v): el error en mg/dL y su velocidad en mg/dL/min.
 *  - La velocidad se amortigua rápido (tauV): una tendencia que se ve en el sensor no dura para siempre.
 *  - El error se desvanece despacio hacia 0 (tauE): si el modelo falló por un hidrato mal estimado, el efecto dura horas.
 *  - Cada lectura (sensor o medición anotada) corrige el estado con más o menos peso según su ruido (R). Una lectura que se aparta
 *    muchísimo de lo esperable (compresión del sensor, por ejemplo) pesa menos.
 *  - Sin lecturas, solo crece la incertidumbre: así la previsión futura vuelve poco a poco al modelo.
 * Es informativo; no sustituye al sensor ni a la medición.
 */
export interface KalmanParams {
  tauE: number; // min: constancia del error del modelo
  tauV: number; // min: duración de una tendencia
  qE: number; // mg/dL² por min: ruido del error
  qV: number; // (mg/dL/min)² por min: ruido de la velocidad
  sd0E: number; // mg/dL: incertidumbre inicial del error (la glucemia previa es una medición)
  sd0V: number; // mg/dL/min
  rSensor: number; // mg/dL²: ruido de una lectura del sensor
  rManual: number; // mg/dL²: ruido de una medición anotada
}

export const KALMAN: KalmanParams = { tauE: 240, tauV: 20, qE: 0.5, qV: 0.01, sd0E: 5, sd0V: 0.3, rSensor: 100, rManual: 36 };

export interface KState {
  t: number;
  e: number;
  v: number;
  p11: number;
  p12: number;
  p22: number;
}

export function iniciarKalman(minutoInicio: number, parametros: KalmanParams = KALMAN): KState {
  return { t: minutoInicio, e: 0, v: 0, p11: parametros.sd0E ** 2, p12: 0, p22: parametros.sd0V ** 2 };
}

/** Avanza el estado hasta el minuto t (sin lecturas). */
export function predecirKalman(estado: KState, minuto: number, parametros: KalmanParams = KALMAN): KState {
  const incrementoMinutos = minuto - estado.t;
  if (incrementoMinutos <= 0) return estado;
  const decaimientoError = Math.exp(-incrementoMinutos / parametros.tauE);
  const decaimientoVelocidad = Math.exp(-incrementoMinutos / parametros.tauV);
  const acoplamiento = parametros.tauV * (1 - decaimientoVelocidad);
  const covarianzaPropagadaError = decaimientoError * estado.p11 + acoplamiento * estado.p12; // (F·P)[0][0]
  const covarianzaPropagadaCruzada = decaimientoError * estado.p12 + acoplamiento * estado.p22; // (F·P)[0][1]
  return {
    t: minuto,
    e: decaimientoError * estado.e + acoplamiento * estado.v,
    v: decaimientoVelocidad * estado.v,
    p11: covarianzaPropagadaError * decaimientoError + covarianzaPropagadaCruzada * acoplamiento + parametros.qE * incrementoMinutos,
    p12: covarianzaPropagadaCruzada * decaimientoVelocidad,
    p22: decaimientoVelocidad * decaimientoVelocidad * estado.p22 + parametros.qV * incrementoMinutos,
  };
}

/** Corrige el estado con una lectura: `resid` = lectura − previsión del modelo en ese minuto; `r` = varianza del ruido de la lectura. */
export function corregirKalman(estado: KState, residuo: number, ruidoLectura: number): KState {
  const innovacion = residuo - estado.e;
  // lectura muy atípica (más de 3 desviaciones): se le da menos peso
  const ruidoEfectivo = Math.max(ruidoLectura, (innovacion * innovacion) / 9 - estado.p11);
  const varianzaInnovacion = estado.p11 + ruidoEfectivo;
  const gananciaError = estado.p11 / varianzaInnovacion;
  const gananciaVelocidad = estado.p12 / varianzaInnovacion;
  return {
    t: estado.t,
    e: estado.e + gananciaError * innovacion,
    v: estado.v + gananciaVelocidad * innovacion,
    p11: (1 - gananciaError) * estado.p11,
    p12: (1 - gananciaError) * estado.p12,
    p22: estado.p22 - gananciaVelocidad * estado.p12,
  };
}

/** Desviación típica (mg/dL) del error estimado. */
export const desviacionKalman = (estado: KState): number => Math.sqrt(Math.max(0, estado.p11));
