/**
 * Aprendizaje del efecto del ejercicio físico sobre la curva de glucosa.
 *
 * Se toman las comidas con actividad física en su intervalo (que el ajuste de hidratos/insulina descarta) y se mira qué parte de la curva real
 * NO explicaba el modelo (la diferencia entre lo medido por el sensor y lo previsto). Esa diferencia se explica con dos coeficientes:
 *
 *     residuo(t) ≈ durante · (horas de actividad ya hechas) + despues · (horas de actividad × fracción del efecto posterior acumulada)
 *
 * en mg/dL por hora de actividad. Salvaguardas: los coeficientes se tiran hacia 0 (con poca información manda el modelo sin ejercicio), se
 * limitan, los valores atípicos pesan menos y solo se incorpora a la curva con suficientes observaciones y si mejora el error en validación
 * cruzada «dejando una comida fuera». Cada tipo de actividad con ≥3 comidas puede apartarse de la media (escala limitada a [0,3 ; 2,5]).
 * Es informativo: la previsión nunca aplica dosis.
 */
import { EJERCICIO_MIN_ACTIVIDADES, EJERCICIO_MIN_EPISODIOS, EJERCICIO_MIN_PUNTOS, ExerciseFit, ModelFit, NO_EXERCISE_FIT, TipoEjercicio } from './predict';
import type { Obs } from './model-fit';

export const EJERCICIO_MIN_GANANCIA = 0.05;
export const EJERCICIO_PRIOR_N = 6;
export const EJERCICIO_TIPO_MIN_EPISODIOS = 3;
export const EJERCICIO_LIMITES: [number, number] = [-100, 40]; // mg/dL por hora de actividad
export const EJERCICIO_ESCALA_LIMITES: [number, number] = [0.3, 2.5];

interface Punto {
  ep: string;
  r: number; // residuo no explicado por hidratos/insulina
  z1: number;
  z2: number;
}

function resolver(puntos: Punto[]): { durante: number; despues: number } {
  const cantidad = puntos.length;
  if (!cantidad) return { durante: 0, despues: 0 };
  const media1 = puntos.reduce((acumulado, punto) => acumulado + punto.z1 * punto.z1, 0) / cantidad;
  const media2 = puntos.reduce((acumulado, punto) => acumulado + punto.z2 * punto.z2, 0) / cantidad;
  const prior1 = EJERCICIO_PRIOR_N * media1 + 1e-9;
  const prior2 = EJERCICIO_PRIOR_N * media2 + 1e-9;
  let durante = 0;
  let despues = 0;
  for (let iteracion = 0; iteracion < 4; iteracion++) {
    let s11 = prior1;
    let s22 = prior2;
    let s12 = 0;
    let s1r = 0;
    let s2r = 0;
    for (const punto of puntos) {
      const residuo = Math.abs(punto.r - (durante * punto.z1 + despues * punto.z2));
      const peso = residuo > 40 ? 40 / residuo : 1;
      s11 += peso * punto.z1 * punto.z1;
      s22 += peso * punto.z2 * punto.z2;
      s12 += peso * punto.z1 * punto.z2;
      s1r += peso * punto.z1 * punto.r;
      s2r += peso * punto.z2 * punto.r;
    }
    const determinante = s11 * s22 - s12 * s12;
    if (!(Math.abs(determinante) > 1e-9)) break;
    durante = (s1r * s22 - s12 * s2r) / determinante;
    despues = (s11 * s2r - s12 * s1r) / determinante;
    durante = Math.min(EJERCICIO_LIMITES[1], Math.max(EJERCICIO_LIMITES[0], durante));
    despues = Math.min(EJERCICIO_LIMITES[1], Math.max(EJERCICIO_LIMITES[0], despues));
  }
  return { durante, despues };
}

function rmse(puntos: Punto[], durante: number, despues: number): number {
  if (!puntos.length) return 0;
  let suma = 0;
  for (const punto of puntos) suma += (punto.r - (durante * punto.z1 + despues * punto.z2)) ** 2;
  return Math.sqrt(suma / puntos.length);
}

function cvRmse(puntos: Punto[]): number {
  if (!puntos.length) return 0;
  const episodios = [...new Set(puntos.map((punto) => punto.ep))];
  let suma = 0;
  for (const episodio of episodios) {
    const { durante, despues } = resolver(puntos.filter((punto) => punto.ep !== episodio));
    for (const punto of puntos) if (punto.ep === episodio) suma += (punto.r - (durante * punto.z1 + despues * punto.z2)) ** 2;
  }
  return Math.sqrt(suma / puntos.length);
}

/**
 * `observaciones`: las de las comidas con ejercicio (ver `collectObs(..., true)`). `ajuste`: el ajuste de hidratos/insulina ya calculado
 * (para quitar de cada punto lo que el modelo ya explica).
 */
export function fitExercise(observaciones: Obs[], ajuste: ModelFit): ExerciseFit {
  const puntos: Punto[] = [];
  const porObservacion = new Map<Punto, Obs>();
  for (const observacion of observaciones) {
    if (observacion.z1 === undefined || observacion.z2 === undefined) continue;
    const ajusteFranja = ajuste.slots?.[observacion.slot];
    const franja = ajusteFranja?.active ? ajusteFranja : ajuste.active ? ajuste : { a: 1, b: 1 };
    const punto: Punto = { ep: observacion.ep, r: observacion.y - (franja.a * observacion.x1 + franja.b * observacion.x2), z1: observacion.z1, z2: observacion.z2 };
    puntos.push(punto);
    porObservacion.set(punto, observacion);
  }
  const episodios = new Set(puntos.map((punto) => punto.ep)).size;
  const actividades = new Set(observaciones.flatMap((observacion) => observacion.actividades ?? [])).size;
  const base: ExerciseFit = { ...NO_EXERCISE_FIT, episodes: episodios, activities: actividades, points: puntos.length, types: {} };
  if (!puntos.length) return base;

  const { durante, despues } = resolver(puntos);
  const antes = rmse(puntos, 0, 0);
  const errorCruzado = cvRmse(puntos);
  const suficiente = episodios >= EJERCICIO_MIN_EPISODIOS && actividades >= EJERCICIO_MIN_ACTIVIDADES && puntos.length >= EJERCICIO_MIN_PUNTOS;
  const active = suficiente && antes > 0 && 1 - errorCruzado / antes >= EJERCICIO_MIN_GANANCIA;

  // escala por tipo de actividad (solo con comidas en las que todas las actividades son de ese tipo, para no mezclar efectos)
  const types: Record<string, TipoEjercicio> = {};
  const nombres: Record<string, string> = {};
  const porTipo = new Map<string, { numerador: number; denominador: number; episodios: Set<string> }>();
  for (const [punto, observacion] of porObservacion) {
    const claves = Object.keys(observacion.tipos ?? {});
    for (const clave of claves) nombres[clave] = observacion.nombres?.[clave] ?? clave;
    if (claves.length !== 1) continue;
    const clave = claves[0];
    const prediccion = durante * punto.z1 + despues * punto.z2;
    const acumulado = porTipo.get(clave) ?? { numerador: 0, denominador: 0, episodios: new Set<string>() };
    acumulado.numerador += prediccion * punto.r;
    acumulado.denominador += prediccion * prediccion;
    acumulado.episodios.add(punto.ep);
    porTipo.set(clave, acumulado);
  }
  const mediaPrediccion2 = puntos.reduce((acumulado, punto) => acumulado + (durante * punto.z1 + despues * punto.z2) ** 2, 0) / puntos.length;
  for (const [clave, acumulado] of porTipo) {
    const prior = EJERCICIO_PRIOR_N * mediaPrediccion2;
    const escalaBruta = acumulado.denominador + prior > 1e-9 ? (acumulado.numerador + prior) / (acumulado.denominador + prior) : 1;
    const escala = Math.min(EJERCICIO_ESCALA_LIMITES[1], Math.max(EJERCICIO_ESCALA_LIMITES[0], escalaBruta));
    types[clave] = { nombre: nombres[clave] ?? clave, escala: Math.round(escala * 100) / 100, episodes: acumulado.episodios.size, active: active && acumulado.episodios.size >= EJERCICIO_TIPO_MIN_EPISODIOS };
  }
  return { active, episodes: episodios, activities: actividades, points: puntos.length, durante: Math.round(durante * 10) / 10, despues: Math.round(despues * 10) / 10, rmseBefore: Math.round(antes), rmseAfter: Math.round(errorCruzado), types };
}
