/**
 * Lo probable que es que una diferencia entre dos grupos de comidas (o de actividades) salga por casualidad. Cálculo puro.
 * Lo usan las recomendaciones (`recommendations.ts`) y los patrones de alimentos (`food-patterns.ts`).
 */

/** Proporción de falsas pautas que se tolera entre las que se enseñan (Benjamini–Hochberg). */
export const FALSOS_HALLAZGOS_TOLERADOS = 0.1;

const logaritmosFactoriales: number[] = [0];
function logaritmoFactorial(numero: number): number {
  for (let siguiente = logaritmosFactoriales.length; siguiente <= numero; siguiente++) logaritmosFactoriales.push(logaritmosFactoriales[siguiente - 1] + Math.log(siguiente));
  return logaritmosFactoriales[numero];
}
const logaritmoCombinaciones = (total: number, elegidos: number): number => logaritmoFactorial(total) - logaritmoFactorial(elegidos) - logaritmoFactorial(total - elegidos);

/** Prueba exacta de Fisher (una cola): probabilidad de ver por azar tantos picos o más en el grupo. */
export function probabilidadPorAzar(picosGrupo: number, casosGrupo: number, picosResto: number, casosResto: number): number {
  const picosTotales = picosGrupo + picosResto;
  const casosTotales = casosGrupo + casosResto;
  let probabilidad = 0;
  for (let picos = picosGrupo; picos <= Math.min(casosGrupo, picosTotales); picos++) {
    if (picosTotales - picos > casosResto) continue;
    probabilidad += Math.exp(logaritmoCombinaciones(casosGrupo, picos) + logaritmoCombinaciones(casosResto, picosTotales - picos) - logaritmoCombinaciones(casosTotales, picosTotales));
  }
  return Math.min(1, probabilidad);
}

/** Corte de Benjamini–Hochberg: probabilidad máxima que se acepta con esta lista de comparaciones (−1 si ninguna pasa). */
export function corteDeAzar(probabilidades: number[]): number {
  const ordenadas = [...probabilidades].sort((primera, segunda) => primera - segunda);
  let corte = -1;
  ordenadas.forEach((probabilidad, posicion) => {
    if (probabilidad <= (FALSOS_HALLAZGOS_TOLERADOS * (posicion + 1)) / ordenadas.length) corte = probabilidad;
  });
  return corte;
}
