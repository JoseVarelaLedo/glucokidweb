/**
 * Recomendaciones al terminar el día, la semana, el mes o el año, a partir de lo que se ha repetido en los registros de esta persona.
 *
 * Cálculo puro (sin Angular). Se compara cómo salen las comidas, las actividades y las noches con una característica (un alimento, una combinación, una
 * hora, un suplemento…) frente a las que no la tienen, y solo se recomienda algo si se repite lo bastante y es difícil que sea casualidad:
 *  - casos, días y picos mínimos (constantes de abajo);
 *  - prueba exacta de Fisher, corregida por el número de comparaciones (Benjamini–Hochberg): al probar decenas de alimentos, alguno saldría mal por azar;
 *  - solo se señalan alimentos con hidratos y combinaciones de ellos; de los que no los tienen anotados se avisa aparte, por si influye con qué se combinan;
 *  - el modelo predictivo (ajustado a esta persona y, si está activa, con la corrección de TensorFlow) dice si la subida se sale de lo que ya
 *    explican las raciones y la insulina anotadas. Así se distingue «este alimento sube más de lo esperable» de «había más raciones o menos insulina».
 *
 * LÍMITE: nunca se recomienda cambiar una dosis de insulina ni una cantidad concreta de suplemento. Son asociaciones, no causas, y no tienen base médica:
 * lo que apunte a la pauta se deja como tema para comentar con el equipo de endocrinología.
 */
import { median, sensorAt } from './calibration';
import { DateRange, Period, UMBRAL_HIPER, UMBRAL_HIPO } from './evolution';
import { Episode as ComidaValorada, MIN_WINDOW, SKIP_FIRST_MIN, WINDOW_MIN, avisoSinHidratos, buildEpisodes, clavesConHidratos, describirIntervalos, detalleDeAcompanantes, intervalosDePicos } from './food-patterns';
import { DayRecord, Food, Meal, Settings } from './models';
import { analyzeNights, findingsOf } from './overnight';
import { Episode as PrevisionComida, Level, ModelFit, ResidualHook, actividadesDelDia, analyzeDay, formatearHora, horaAMinutos, mealRations, planCarbs, predictedAt } from './predict';
import { corteDeAzar, probabilidadPorAzar } from './probabilidad-por-azar';
import { addDays, formatearNumero, formatearRaciones, textoAFecha } from './util';

/* ---------------- parámetros ---------------- */

/** Días hacia atrás de los que se aprende (el año usa el año entero): un día o una semana sueltos no tienen repeticiones suficientes. */
export const DIAS_DE_APRENDIZAJE = 90;
/** Casos, días distintos y picos mínimos para hablar de una pauta, y casos mínimos con los que comparar. */
export const CASOS_MINIMOS = 4;
export const DIAS_MINIMOS = 3;
export const PICOS_MINIMOS = 3;
export const CASOS_COMPARACION_MINIMOS = 4;
/** Fracción mínima de casos con pico y diferencia mínima con el resto. */
export const FRACCION_MINIMA_CON_PICO = 0.5;
export const DIFERENCIA_MINIMA = 0.2;
/** Diferencia (mg/dL) entre lo medido y lo previsto a partir de la cual se dice que el modelo no explica la subida o la bajada. */
export const DESVIACION_RELEVANTE = 20;
/** Fracción de actividades con bajada a partir de la cual se recomienda preparar un suplemento. */
export const FRACCION_BAJADAS_ACTIVIDAD = 0.4;
/** Minutos tras acabar la actividad en los que una bajada se le atribuye. */
export const MINUTOS_TRAS_ACTIVIDAD = 120;
/** Espera (min) entre la insulina y la comida que separa «con espera» de «sin espera». */
export const MINUTOS_DE_ESPERA = 10;
/** Glucemia mínima antes de comer para poder hablar de esperar tras la insulina. */
export const GLUCEMIA_MINIMA_PARA_ESPERAR = 100;
/** Un indicio pide menos que una recomendación: se enseña aparte, como algo que puede ser casualidad. */
export const CASOS_MINIMOS_INDICIO = 2;
export const PROBABILIDAD_MAXIMA_INDICIO = 0.2;
export const MAXIMO_INDICIOS = 4;
export const MAXIMO_AVISOS_SIN_HIDRATOS = 3;
export const UMBRAL_HIPO_IMPORTANTE = 54;
export const UMBRAL_HIPER_IMPORTANTE = 250;
/** Referencias generales de las guías pediátricas de ejercicio (EASD/ISPAD 2020): empezar desde 90 mg/dL; por encima de 270, mirar cetonas. */
export const GLUCEMIA_MINIMA_EJERCICIO = 90;
export const GLUCEMIA_CETONAS_EJERCICIO = 270;

const MINUTOS_DEL_DIA = 1440;
const MAXIMO_POR_CATEGORIA = 4;
const LECTURAS_MINIMAS_NOCHE = 12;

/* ---------------- tipos ---------------- */

export type PeriodoRecomendacion = 'dia' | Period;
export type CategoriaRecomendacion = 'alimentos' | 'combinaciones' | 'actividad' | 'habitos' | 'horas' | 'equipoMedico';

export const TITULO_CATEGORIA: Record<CategoriaRecomendacion, string> = {
  alimentos: 'Alimentos',
  combinaciones: 'Combinaciones de alimentos',
  actividad: 'Actividad física y suplementos',
  habitos: 'Rutina de las comidas',
  horas: 'Horas a vigilar',
  equipoMedico: 'Para comentar con el equipo médico',
};
export const ORDEN_CATEGORIAS = Object.keys(TITULO_CATEGORIA) as CategoriaRecomendacion[];

export interface Recomendacion {
  id: string;
  categoria: CategoriaRecomendacion;
  nivel: Level;
  /** Qué conviene hacer. */
  titulo: string;
  consejo: string;
  /** Datos en los que se basa. */
  motivo: string;
  /** Casos del historial en los que se basa y cuántos de ellos son del periodo que se mira. */
  casos: number;
  casosEnPeriodo: number;
  confianza: 'alta' | 'media';
}

/** Algo que ha pasado en el periodo (no es una pauta). */
export interface HechoDelPeriodo {
  nivel: Level;
  texto: string;
}

export interface ResumenRecomendaciones {
  hechos: HechoDelPeriodo[];
  /** Pautas con algún caso en el periodo, y las demás pautas aprendidas. */
  delPeriodo: Recomendacion[];
  otrasAprendidas: Recomendacion[];
  comidasValoradas: number;
  actividadesValoradas: number;
  diasConDatos: number;
  /** El periodo tiene alguna glucemia. */
  periodoConDatos: boolean;
  /** Alimentos que apuntan a subidas o bajadas pero aún no se repiten lo bastante para recomendar nada. */
  indiciosDeAlimentos: Recomendacion[];
  /** Alimentos sin hidratos anotados que coinciden con picos: por sí solos no los explican, así que solo se avisa de mirar con qué se combinan. */
  avisosSinHidratos: Recomendacion[];
  /** Comidas con alimentos anotados del historial, y cuántas tienen una glucemia posterior con la que valorarlas. */
  comidasConAlimentos: number;
  /** Qué anotar para que las recomendaciones mejoren. */
  datosQueFaltan: string[];
}

export interface EntradaRecomendaciones {
  periodo: PeriodoRecomendacion;
  rango: DateRange;
  /** Registros del periodo y del historial del que se aprende. */
  registros: DayRecord[];
  ajustes: Settings;
  alimentos: Food[];
  ajusteModelo: ModelFit | null;
  correccionTensorFlow: ResidualHook | null;
}

interface Lectura {
  /** Minutos desde las 00:00 del primer día, para poder cruzar la medianoche. */
  minuto: number;
  glucemia: number;
}

interface CasoComida extends ComidaValorada {
  idComida: string;
  raciones: number;
  glucemiaPrevia: number | null;
  bajandoAntes: boolean;
  /** Minutos entre la insulina y la comida (null si falta alguna hora). */
  espera: number | null;
  /** Mediana de (medido − previsto) entre 1 y 3 h después, o null si no hay previsión. */
  desviacionDelModelo: number | null;
  conActividadDespues: boolean;
}

interface CasoActividad {
  fecha: string;
  inicio: number;
  fin: number;
  minutoDelDia: number;
  minutoFinDelDia: number;
  tipo: string;
  glucemiaInicial: number | null;
  conSuplemento: boolean;
  valorable: boolean;
  /** Minuto (absoluto) de la primera lectura baja, o null. */
  primeraBajada: number | null;
}

/** Pauta comparada con el resto de casos: se queda o se descarta según lo probable que sea que salga por azar. */
interface PautaCandidata {
  probabilidadPorAzar: number;
  recomendacion: Recomendacion;
}

/* ---------------- estadística ---------------- */

/** ¿Podría el grupo llegar a ser significativo con el reparto más claro posible? Si no, ni se prueba (no gasta comparaciones). */
const puedeSerConcluyente = (casosGrupo: number, picosTotales: number, casosResto: number): boolean => {
  const picosMaximos = Math.min(casosGrupo, picosTotales);
  return probabilidadPorAzar(picosMaximos, casosGrupo, picosTotales - picosMaximos, casosResto) <= 0.05;
};

interface Comparacion {
  casos: number;
  picos: number;
  dias: number;
  fraccion: number;
  casosResto: number;
  picosResto: number;
  fraccionResto: number;
  probabilidad: number;
}

function comparar<Caso>(grupo: Caso[], resto: Caso[], tienePico: (caso: Caso) => boolean, fechaDe: (caso: Caso) => string): Comparacion {
  const picos = grupo.filter(tienePico).length;
  const picosResto = resto.filter(tienePico).length;
  return {
    casos: grupo.length,
    picos,
    dias: new Set(grupo.map(fechaDe)).size,
    fraccion: grupo.length ? picos / grupo.length : 0,
    casosResto: resto.length,
    picosResto,
    fraccionResto: resto.length ? picosResto / resto.length : 0,
    probabilidad: probabilidadPorAzar(picos, grupo.length, picosResto, resto.length),
  };
}

const sePuedeComparar = (comparacion: Comparacion): boolean =>
  comparacion.casos >= CASOS_MINIMOS &&
  comparacion.dias >= DIAS_MINIMOS &&
  comparacion.casosResto >= CASOS_COMPARACION_MINIMOS &&
  puedeSerConcluyente(comparacion.casos, comparacion.picos + comparacion.picosResto, comparacion.casosResto);

const esPautaClara = (comparacion: Comparacion): boolean =>
  comparacion.picos >= PICOS_MINIMOS && comparacion.fraccion >= FRACCION_MINIMA_CON_PICO && comparacion.fraccion - comparacion.fraccionResto >= DIFERENCIA_MINIMA;

const confianzaDe = (comparacion: Comparacion): Recomendacion['confianza'] => (comparacion.casos >= 10 && comparacion.probabilidad < 0.01 ? 'alta' : 'media');

const fechaDeComida = (caso: CasoComida): string => caso.date;
const fechaDeActividad = (caso: CasoActividad): string => caso.fecha;

/* ---------------- textos ---------------- */

const enteroConSigno = (valor: number): string => `${valor > 0 ? '+' : '−'}${Math.abs(Math.round(valor))}`;
const porcentaje = (fraccion: number): string => `${Math.round(fraccion * 100)} %`;
const deTantas = (picos: number, casos: number): string => `${picos} de ${casos}`;
/** «Desayuno» → «el desayuno»; «Cena» → «la cena». */
function comidaConArticulo(nombre: string): string {
  const enMinusculas = nombre.trim().toLowerCase();
  return `${/^(desayuno|almuerzo|tentempié|resopón)/.test(enMinusculas) ? 'el' : 'la'} ${enMinusculas}`;
}
/** «de» + «el desayuno» → «del desayuno». */
const deComida = (comidaConSuArticulo: string): string => `de ${comidaConSuArticulo}`.replace(/^de el /, 'del ');
const listaDeTexto = (elementos: string[]): string => (elementos.length < 2 ? elementos.join('') : `${elementos.slice(0, -1).join(', ')} y ${elementos[elementos.length - 1]}`);
const duracionEnTexto = (minutos: number): string => (minutos < 90 ? `${Math.max(5, Math.round(minutos / 5) * 5)} min` : `${formatearNumero(Math.round(minutos / 30) / 2, 1)} h`);

/* ---------------- preparación de los datos ---------------- */

function lecturasDelDia(dia: DayRecord): Lectura[] {
  const lecturas: Lectura[] = [];
  const anotar = (hora: string | null | undefined, glucemia: number | null | undefined): void => {
    const minuto = horaAMinutos(hora);
    if (minuto !== null && typeof glucemia === 'number' && Number.isFinite(glucemia) && glucemia > 0) lecturas.push({ minuto, glucemia });
  };
  for (const comida of dia.meals ?? []) {
    anotar(comida.before?.time, comida.before?.value);
    anotar(comida.after?.time, comida.after?.value);
  }
  for (const medicion of dia.extras ?? []) anotar(medicion.time, medicion.value);
  for (const actividad of dia.activities ?? []) {
    anotar(actividad.start, actividad.before?.value);
    anotar(actividad.end, actividad.after?.value);
  }
  const serieSensor = Array.isArray(dia.sensor) ? dia.sensor : [];
  for (let indice = 0; indice + 1 < serieSensor.length; indice += 2) {
    if (Number.isFinite(serieSensor[indice]) && serieSensor[indice + 1] > 0) lecturas.push({ minuto: serieSensor[indice], glucemia: serieSensor[indice + 1] });
  }
  return lecturas;
}

/** Todas las glucemias del historial en una sola línea de tiempo. */
class LineaDeTiempo {
  readonly lecturas: Lectura[] = [];
  private readonly primerDia: Date;

  constructor(dias: DayRecord[]) {
    this.primerDia = textoAFecha(dias[0]?.date ?? '2000-01-01');
    for (const dia of dias) {
      const inicioDelDia = this.inicioDelDia(dia.date);
      for (const lectura of lecturasDelDia(dia)) this.lecturas.push({ minuto: inicioDelDia + lectura.minuto, glucemia: lectura.glucemia });
    }
    this.lecturas.sort((primera, segunda) => primera.minuto - segunda.minuto);
  }

  inicioDelDia(fecha: string): number {
    return Math.round((textoAFecha(fecha).getTime() - this.primerDia.getTime()) / 86_400_000) * MINUTOS_DEL_DIA;
  }

  /** Lecturas con desde ≤ minuto < hasta. */
  entre(desde: number, hasta: number): Lectura[] {
    let izquierda = 0;
    let derecha = this.lecturas.length;
    while (izquierda < derecha) {
      const centro = (izquierda + derecha) >> 1;
      if (this.lecturas[centro].minuto < desde) izquierda = centro + 1;
      else derecha = centro;
    }
    let final = izquierda;
    while (final < this.lecturas.length && this.lecturas[final].minuto < hasta) final++;
    return this.lecturas.slice(izquierda, final);
  }
}

/** Mediana de lo que la glucemia real se aparta de la prevista entre 1 y 3 h después de empezar la comida. */
function desviacionRespectoAlModelo(prevision: PrevisionComida | undefined, dia: DayRecord): number | null {
  if (!prevision || prevision.points.length < 2 || prevision.confidence === 'baja') return null;
  const lecturas = lecturasDelDia(dia)
    .map((lectura) => ({ t: lectura.minuto, g: lectura.glucemia }))
    .sort((primera, segunda) => primera.t - segunda.t);
  const desviaciones: number[] = [];
  // antes de la última lectura (nowT) la curva guardada es la previsión original; después ya está corregida con lo medido y no sirve para comparar
  const limite = Math.min(prevision.t0 + 180, prevision.nowT === undefined ? Infinity : prevision.nowT - 1);
  for (let minuto = prevision.t0 + 60; minuto <= limite; minuto += 15) {
    const medida = sensorAt(lecturas, minuto);
    const prevista = predictedAt(prevision, minuto);
    if (medida && prevista !== null) desviaciones.push(medida.v - prevista);
  }
  // sin sensor continuo quedan las mediciones sueltas, que ya vienen comparadas con la previsión original
  if (!desviaciones.length) {
    for (const desviacion of prevision.deviations) if (desviacion.t >= prevision.t0 + 60 && desviacion.t <= prevision.t0 + 180) desviaciones.push(desviacion.dev);
  }
  return desviaciones.length ? median(desviaciones) : null;
}

const minutoDeComida = (comida: Meal): number | null => horaAMinutos(comida.foodTime) ?? horaAMinutos(comida.before?.time);

/**
 * Glucemias que cuentan como resultado de una comida: hasta 4 h después o hasta que empieza la siguiente. La medición de antes de la comida siguiente
 * sí cuenta (con capilares suele ser la única que hay), y las de la cena siguen después de medianoche.
 */
function glucemiasTrasLaComida(inicioComida: number, iniciosDeComida: number[], lineaDeTiempo: LineaDeTiempo): Lectura[] {
  const comidaSiguiente = iniciosDeComida.find((inicio) => inicio > inicioComida + 5) ?? Infinity;
  const final = Math.min(inicioComida + WINDOW_MIN, comidaSiguiente);
  if (final - inicioComida < MIN_WINDOW) return [];
  return lineaDeTiempo.entre(inicioComida + SKIP_FIRST_MIN, final + 1);
}

function reunirComidas(entrada: EntradaRecomendaciones, dias: DayRecord[], lineaDeTiempo: LineaDeTiempo): CasoComida[] {
  const casos: CasoComida[] = [];
  const iniciosDeComida = dias
    .flatMap((dia) => (dia.meals ?? []).filter((comida) => comida.kind === 'rapida').map((comida) => ({ dia, minuto: minutoDeComida(comida) })))
    .filter((inicio): inicio is { dia: DayRecord; minuto: number } => inicio.minuto !== null)
    .map(({ dia, minuto }) => lineaDeTiempo.inicioDelDia(dia.date) + minuto)
    .sort((primero, segundo) => primero - segundo);
  for (const dia of dias) {
    const comidasValoradas = buildEpisodes([dia], entrada.alimentos).episodes;
    if (!comidasValoradas.length) continue;
    const previsiones = analyzeDay(dia, entrada.ajustes, entrada.alimentos, entrada.ajusteModelo, entrada.correccionTensorFlow).episodes;
    const actividades = actividadesDelDia(dia);
    for (const comidaValorada of comidasValoradas) {
      const comida = dia.meals.find((candidata) => candidata.name === comidaValorada.meal && minutoDeComida(candidata) === comidaValorada.t);
      if (!comida) continue;
      const minutoInsulina = horaAMinutos(comida.before?.time);
      const minutoInicioComida = horaAMinutos(comida.foodTime);
      const espera = minutoInsulina !== null && minutoInicioComida !== null && (comida.before.units ?? 0) > 0 ? minutoInicioComida - minutoInsulina : null;
      const inicioDelDia = lineaDeTiempo.inicioDelDia(dia.date);
      const lecturasPosteriores = glucemiasTrasLaComida(inicioDelDia + comidaValorada.t, iniciosDeComida, lineaDeTiempo);
      const lecturasAltas = lecturasPosteriores.filter((lectura) => lectura.glucemia > UMBRAL_HIPER);
      const lecturasBajas = lecturasPosteriores.filter((lectura) => lectura.glucemia < UMBRAL_HIPO);
      casos.push({
        ...comidaValorada,
        evaluable: lecturasPosteriores.length > 0,
        hyper: lecturasAltas.length > 0,
        hypo: lecturasBajas.length > 0,
        minutoDelMaximo: lecturasAltas.length ? lecturasAltas.reduce((masAlta, lectura) => (lectura.glucemia > masAlta.glucemia ? lectura : masAlta)).minuto - inicioDelDia : null,
        minutoDelMinimo: lecturasBajas.length ? lecturasBajas.reduce((masBaja, lectura) => (lectura.glucemia < masBaja.glucemia ? lectura : masBaja)).minuto - inicioDelDia : null,
        idComida: comida.injectionId,
        raciones: mealRations(comida, entrada.alimentos),
        glucemiaPrevia: comida.before?.value ?? null,
        bajandoAntes: comida.before?.arrow === 'down' || comida.before?.arrow === 'downRight',
        espera: espera !== null && espera >= 0 && espera <= 60 ? espera : null,
        desviacionDelModelo: desviacionRespectoAlModelo(
          previsiones.find((prevision) => prevision.mealId === comida.injectionId),
          dia,
        ),
        conActividadDespues: actividades.some((actividad) => actividad.inicio >= comidaValorada.t && actividad.inicio <= comidaValorada.t + 120),
      });
    }
  }
  return casos;
}

function reunirActividades(dias: DayRecord[], lineaDeTiempo: LineaDeTiempo): CasoActividad[] {
  const casos: CasoActividad[] = [];
  for (const dia of dias) {
    const inicioDelDia = lineaDeTiempo.inicioDelDia(dia.date);
    for (const actividad of actividadesDelDia(dia)) {
      const anotada = dia.activities.find((candidata) => candidata.id === actividad.id);
      const inicio = inicioDelDia + actividad.inicio;
      const fin = inicioDelDia + actividad.fin;
      const lecturaCercana = lineaDeTiempo.entre(inicio - 15, inicio + 6).sort((primera, segunda) => Math.abs(primera.minuto - inicio) - Math.abs(segunda.minuto - inicio))[0];
      const glucemiaInicial = anotada?.before?.value ?? lecturaCercana?.glucemia ?? null;
      const lecturasPosteriores = lineaDeTiempo.entre(inicio + 6, fin + MINUTOS_TRAS_ACTIVIDAD);
      const yaEstabaBaja = glucemiaInicial !== null && glucemiaInicial < UMBRAL_HIPO;
      casos.push({
        fecha: dia.date,
        inicio,
        fin,
        minutoDelDia: actividad.inicio,
        minutoFinDelDia: actividad.fin,
        tipo: actividad.tipo,
        glucemiaInicial,
        conSuplemento: !!anotada?.supplemented,
        valorable: lecturasPosteriores.length > 0 && !yaEstabaBaja,
        primeraBajada: lecturasPosteriores.find((lectura) => lectura.glucemia < UMBRAL_HIPO)?.minuto ?? null,
      });
    }
  }
  return casos;
}

/* ---------------- reglas ---------------- */

type EstaEnPeriodo = (fecha: string) => boolean;
type TipoPico = 'hiper' | 'hipo';

const contarEnPeriodo = <Caso>(casos: Caso[], fechaDe: (caso: Caso) => string, estaEnPeriodo: EstaEnPeriodo): number => casos.filter((caso) => estaEnPeriodo(fechaDe(caso))).length;

function quedarseConLasClaras(candidatas: PautaCandidata[], comparacionesHechas: number[]): Recomendacion[] {
  const corte = corteDeAzar(comparacionesHechas);
  return candidatas
    .filter((candidata) => candidata.probabilidadPorAzar <= corte)
    .sort((primera, segunda) => primera.probabilidadPorAzar - segunda.probabilidadPorAzar)
    .map((candidata) => candidata.recomendacion);
}

function agruparPorComida(casos: CasoComida[]): Map<string, CasoComida[]> {
  const grupos = new Map<string, CasoComida[]>();
  for (const caso of casos) {
    const grupo = grupos.get(caso.idComida);
    if (grupo) grupo.push(caso);
    else grupos.set(caso.idComida, [caso]);
  }
  return grupos;
}

interface GrupoDeAlimentos {
  clave: string;
  nombres: string[];
  casos: CasoComida[];
}

/** Comidas que llevan cada alimento y cada pareja de alimentos, de entre los que cumplen la condición. */
function agruparPorAlimentos(casos: CasoComida[], seTieneEnCuenta: (claveAlimento: string) => boolean): { alimentos: Map<string, GrupoDeAlimentos>; parejas: Map<string, GrupoDeAlimentos & { claves: [string, string] }> } {
  const alimentos = new Map<string, GrupoDeAlimentos>();
  const parejas = new Map<string, GrupoDeAlimentos & { claves: [string, string] }>();
  for (const caso of casos) {
    const ordenados = caso.foods.filter((alimento) => seTieneEnCuenta(alimento.key)).sort((primero, segundo) => primero.key.localeCompare(segundo.key));
    ordenados.forEach((alimento, posicion) => {
      const grupo = alimentos.get(alimento.key) ?? { clave: alimento.key, nombres: [alimento.label], casos: [] };
      grupo.casos.push(caso);
      alimentos.set(alimento.key, grupo);
      for (const acompanante of ordenados.slice(posicion + 1)) {
        const clavePareja = `${alimento.key}+${acompanante.key}`;
        const pareja = parejas.get(clavePareja) ?? { clave: clavePareja, claves: [alimento.key, acompanante.key] as [string, string], nombres: [alimento.label, acompanante.label], casos: [] };
        pareja.casos.push(caso);
        parejas.set(clavePareja, pareja);
      }
    });
  }
  return { alimentos, parejas };
}

/** Qué añade el modelo predictivo: si la subida o la bajada va más allá de lo que explican las raciones y la insulina anotadas. */
function lecturaDelModelo(casos: CasoComida[], tipoPico: TipoPico): { explicadoPorCantidadOInsulina: boolean; texto: string } {
  const desviaciones = casos.map((caso) => caso.desviacionDelModelo).filter((desviacion): desviacion is number => desviacion !== null);
  if (desviaciones.length < PICOS_MINIMOS) return { explicadoPorCantidadOInsulina: false, texto: '' };
  const desviacionMediana = median(desviaciones);
  const vaMasAlla = tipoPico === 'hiper' ? desviacionMediana >= DESVIACION_RELEVANTE : desviacionMediana <= -DESVIACION_RELEVANTE;
  return vaMasAlla
    ? { explicadoPorCantidadOInsulina: false, texto: ` Además, la glucemia se apartó ${enteroConSigno(desviacionMediana)} mg/dL (mediana) de lo que el modelo preveía para esas raciones y esa insulina.` }
    : { explicadoPorCantidadOInsulina: true, texto: ' El modelo ya preveía un resultado parecido con las raciones y la insulina anotadas, así que puede pesar más la cantidad que el alimento.' };
}

interface CandidataAlimentos extends PautaCandidata {
  idComida: string;
  comidasDelGrupo: CasoComida[];
  fraccionResto: number;
}

/** Grupo que junta todas las comidas del día: un alimento repartido entre varias comidas no se repite lo bastante en ninguna. */
const TODAS_LAS_COMIDAS = 'todas';

/**
 * Comidas con las que se compara un grupo: solo de los momentos del día en los que ese grupo se ha tomado, y cuántos picos cabría esperar en ellas.
 * Así un alimento del desayuno no parece malo solo porque el desayuno suba más que el resto.
 */
function comidasComparables(grupo: CasoComida[], todas: CasoComida[]): { resto: CasoComida[]; fraccionEsperada: (tienePico: (caso: CasoComida) => boolean) => number } {
  const enGrupo = new Set(grupo);
  const restoPorComida = agruparPorComida(todas.filter((caso) => !enGrupo.has(caso)));
  const grupoPorComida = agruparPorComida(grupo);
  return {
    resto: [...grupoPorComida.keys()].flatMap((idComida) => restoPorComida.get(idComida) ?? []),
    fraccionEsperada: (tienePico) => {
      let picosEsperados = 0;
      let casosComparados = 0;
      for (const [idComida, casosGrupo] of grupoPorComida) {
        const casosResto = restoPorComida.get(idComida);
        if (!casosResto) continue;
        picosEsperados += (casosGrupo.length * casosResto.filter(tienePico).length) / casosResto.length;
        casosComparados += casosGrupo.length;
      }
      return casosComparados ? picosEsperados / casosComparados : 1;
    },
  };
}

interface CandidataIndicio extends PautaCandidata {
  clavesAlimentos: string[];
  nombres: string[];
}

/** Pocas coincidencias, pero más de las que cabría esperar: se enseña como algo a vigilar, sin recomendar evitarlo. */
const esIndicio = (comparacion: Comparacion, superaLoEsperado: boolean): boolean =>
  superaLoEsperado &&
  comparacion.picos >= CASOS_MINIMOS_INDICIO &&
  comparacion.dias >= CASOS_MINIMOS_INDICIO &&
  comparacion.fraccion >= FRACCION_MINIMA_CON_PICO &&
  comparacion.probabilidad <= PROBABILIDAD_MAXIMA_INDICIO;

const porMenorProbabilidad = (primera: PautaCandidata, segunda: PautaCandidata): number => primera.probabilidadPorAzar - segunda.probabilidadPorAzar;

/**
 * Alimentos sin hidratos anotados que coinciden con picos. No suben la glucemia por sí solos, así que nunca se recomienda evitarlos ni entran en las
 * comparaciones de los demás: solo se avisa de mirar con qué se combinan y a qué horas llegan los picos.
 */
function avisarDeAlimentosSinHidratos(comidas: CasoComida[], conHidratos: Set<string>, estaEnPeriodo: EstaEnPeriodo): Recomendacion[] {
  const candidatas: CandidataIndicio[] = [];
  for (const tipoPico of ['hipo', 'hiper'] as const) {
    const tienePico = (caso: CasoComida): boolean => (tipoPico === 'hiper' ? caso.hyper : caso.hypo);
    const valorables = comidas.filter((caso) => caso.evaluable && (tipoPico === 'hiper' ? caso.hyperEligible : caso.hypoEligible));
    for (const grupo of agruparPorAlimentos(valorables, (clave) => !conHidratos.has(clave)).alimentos.values()) {
      const { resto, fraccionEsperada } = comidasComparables(grupo.casos, valorables);
      const comparacion = comparar(grupo.casos, resto, tienePico, fechaDeComida);
      if (!esIndicio(comparacion, comparacion.fraccion - fraccionEsperada(tienePico) >= DIFERENCIA_MINIMA)) continue;
      const nombre = grupo.nombres[0];
      const descripcionPico = tipoPico === 'hiper' ? `pasó de ${UMBRAL_HIPER} mg/dL` : `bajó de ${UMBRAL_HIPO} mg/dL`;
      candidatas.push({
        clavesAlimentos: [grupo.clave],
        nombres: grupo.nombres,
        probabilidadPorAzar: comparacion.probabilidad,
        recomendacion: {
          id: `sinHidratos|${tipoPico}|${grupo.clave}`,
          categoria: 'alimentos',
          nivel: 'info',
          titulo: `«${nombre}»: mira con qué se combina`,
          consejo: avisoSinHidratos(grupo.clave, nombre, grupo.casos, tipoPico),
          motivo: `En ${deTantas(comparacion.picos, comparacion.casos)} comidas la glucemia ${descripcionPico} en las 4 h siguientes, frente a ${deTantas(comparacion.picosResto, comparacion.casosResto)} sin ese alimento.${detalleDeAcompanantes(grupo.clave, valorables, conHidratos, tipoPico)}`,
          casos: comparacion.casos,
          casosEnPeriodo: contarEnPeriodo(grupo.casos, fechaDeComida, estaEnPeriodo),
          confianza: 'media',
        },
      });
    }
  }
  const alimentosYaVistos = new Set<string>();
  return candidatas
    .sort(porMenorProbabilidad)
    .filter(({ clavesAlimentos: [clave] }) => !alimentosYaVistos.has(clave) && alimentosYaVistos.add(clave))
    .slice(0, MAXIMO_AVISOS_SIN_HIDRATOS)
    .map((candidata) => candidata.recomendacion);
}

/** Alimentos con hidratos, y combinaciones de ellos, que salen peor que el resto de las comidas con hidratos. */
function recomendarAlimentos(comidas: CasoComida[], conHidratos: Set<string>, estaEnPeriodo: EstaEnPeriodo): { recomendaciones: Recomendacion[]; indicios: Recomendacion[] } {
  const recomendaciones: Recomendacion[] = [];
  const indiciosDeParejas: CandidataIndicio[] = [];
  const indiciosDeAlimentos: CandidataIndicio[] = [];
  // una comida sin hidratos casi nunca sube: compararla con las demás haría parecer malo a cualquier alimento con hidratos
  const comidasConHidratos = comidas.filter((caso) => caso.foods.some((alimento) => conHidratos.has(alimento.key)));
  for (const tipoPico of ['hipo', 'hiper'] as const) {
    const tienePico = (caso: CasoComida): boolean => (tipoPico === 'hiper' ? caso.hyper : caso.hypo);
    const valorables = comidasConHidratos.filter((caso) => caso.evaluable && (tipoPico === 'hiper' ? caso.hyperEligible : caso.hypoEligible));
    const comparacionesHechas: number[] = [];
    const candidatasPareja: CandidataAlimentos[] = [];
    const candidatasAlimento: CandidataAlimentos[] = [];

    for (const [idComida, casosComida] of [...agruparPorComida(valorables), [TODAS_LAS_COMIDAS, valorables] as const]) {
      const esTodasLasComidas = idComida === TODAS_LAS_COMIDAS;
      if (!casosComida.length) continue;
      const nombreComida = comidaConArticulo(casosComida[casosComida.length - 1].meal);
      const { alimentos, parejas } = agruparPorAlimentos(casosComida, (clave) => conHidratos.has(clave));
      const descripcionPico = tipoPico === 'hiper' ? `pasó de ${UMBRAL_HIPER} mg/dL` : `bajó de ${UMBRAL_HIPO} mg/dL`;
      const redactar = (nombres: string[], casosGrupo: CasoComida[], comparacion: Comparacion, categoria: 'alimentos' | 'combinaciones', alternativas: string[]): Recomendacion => {
        const modelo = lecturaDelModelo(casosGrupo, tipoPico);
        const nombreGrupo = listaDeTexto(nombres.map((nombre) => `«${nombre}»`));
        const intervaloDeLosPicos = describirIntervalos(intervalosDePicos(casosGrupo, tipoPico));
        const enComida = esTodasLasComidas ? 'en cualquier comida' : `en ${nombreComida}`;
        const sonVarios = nombres.length > 1;
        const titulo = modelo.explicadoPorCantidadOInsulina
          ? `Revisa la cantidad de ${nombreGrupo} ${enComida}`
          : sonVarios
            ? `Evita juntar ${nombreGrupo} ${enComida}`
            : `Evita ${nombreGrupo} ${enComida}`;
        const alternativa = alternativas.length ? ` ${enComida.replace(/^e/, 'E')} han ido bien ${listaDeTexto(alternativas.map((nombre) => `«${nombre}»`))}.` : '';
        const consejo =
          tipoPico === 'hiper'
            ? modelo.explicadoPorCantidadOInsulina
              ? `Pésalo y comprueba que las raciones anotadas son las reales.${alternativa}`
              : sonVarios
                ? `Tómalos en comidas distintas o cambia uno de los dos.${alternativa}`
                : `Cámbialo por otro alimento con las mismas raciones o déjalo para otra comida.${alternativa}`
            : `Si ${sonVarios ? 'los tomas juntos' : 'lo tomas'}, comprueba que se come todo lo anotado, mide a las 2 h y ten a mano hidratos rápidos.${alternativa}`;
        return {
          id: `${categoria}|${tipoPico}|${idComida}|${nombres.join('+')}`,
          categoria,
          nivel: tipoPico === 'hipo' ? 'alerta' : 'atencion',
          titulo,
          consejo,
          motivo: `En ${deTantas(comparacion.picos, comparacion.casos)} comidas la glucemia ${descripcionPico} en las 4 h siguientes, frente a ${deTantas(comparacion.picosResto, comparacion.casosResto)} comidas con hidratos sin ${sonVarios ? 'esa combinación' : 'ese alimento'}. ${tipoPico === 'hiper' ? 'Los picos' : 'Las bajadas'} se registraron ${intervaloDeLosPicos}.${modelo.texto}`,
          casos: comparacion.casos,
          casosEnPeriodo: contarEnPeriodo(casosGrupo, fechaDeComida, estaEnPeriodo),
          confianza: confianzaDe(comparacion),
        };
      };
      const redactarIndicio = (nombres: string[], clavesAlimentos: string[], casosGrupo: CasoComida[], comparacion: Comparacion, categoria: 'alimentos' | 'combinaciones'): CandidataIndicio => {
        const base = redactar(nombres, casosGrupo, comparacion, categoria, []);
        const nombreGrupo = listaDeTexto(nombres.map((nombre) => `«${nombre}»`));
        const sonVarios = nombres.length > 1;
        return {
          clavesAlimentos,
          nombres,
          probabilidadPorAzar: comparacion.probabilidad,
          recomendacion: {
            ...base,
            id: `indicio|${base.id}`,
            nivel: 'info',
            titulo: `Vigila ${sonVarios ? 'la combinación de ' : ''}${nombreGrupo} ${esTodasLasComidas ? '' : `en ${nombreComida} `}por si ${tipoPico === 'hiper' ? 'sube' : 'baja'} la glucemia`,
            consejo: `La próxima vez, mide a las 2 h y anota bien las raciones. Aún no hay motivo para dejar de ${sonVarios ? 'tomarlos juntos' : 'tomarlo'}.`,
            confianza: 'media',
          },
        };
      };
      // alternativas: alimentos con hidratos que en esa misma comida casi nunca acaban en pico (uno sin hidratos no sustituye las raciones)
      const vanBien = [...alimentos.values()]
        .filter((grupo) => grupo.casos.length >= CASOS_MINIMOS && new Set(grupo.casos.map(fechaDeComida)).size >= DIAS_MINIMOS && grupo.casos.every((caso) => !caso.hypo) && grupo.casos.filter((caso) => caso.hyper).length / grupo.casos.length <= 0.15 && grupo.casos.some((caso) => caso.raciones > 0))
        .sort((primero, segundo) => segundo.casos.length - primero.casos.length)
        .slice(0, 2)
        .map((grupo) => grupo.nombres[0]);

      for (const grupo of alimentos.values()) {
        if (esTodasLasComidas && new Set(grupo.casos.map((caso) => caso.idComida)).size < 2) continue; // ya se ha valorado en su comida
        const { resto, fraccionEsperada } = comidasComparables(grupo.casos, casosComida);
        const comparacion = comparar(grupo.casos, resto, tienePico, fechaDeComida);
        const superaLoEsperado = comparacion.fraccion - fraccionEsperada(tienePico) >= DIFERENCIA_MINIMA;
        if (esIndicio(comparacion, superaLoEsperado)) indiciosDeAlimentos.push(redactarIndicio(grupo.nombres, [grupo.clave], grupo.casos, comparacion, 'alimentos'));
        if (!sePuedeComparar(comparacion)) continue;
        comparacionesHechas.push(comparacion.probabilidad);
        if (esPautaClara(comparacion) && superaLoEsperado) {
          candidatasAlimento.push({
            probabilidadPorAzar: comparacion.probabilidad,
            recomendacion: redactar(grupo.nombres, grupo.casos, comparacion, 'alimentos', vanBien),
            idComida,
            comidasDelGrupo: grupo.casos,
            fraccionResto: comparacion.fraccionResto,
          });
        }
      }
      for (const pareja of parejas.values()) {
        const conPareja = new Set(pareja.casos);
        if (esTodasLasComidas && new Set(pareja.casos.map((caso) => caso.idComida)).size < 2) continue;
        const { resto, fraccionEsperada } = comidasComparables(pareja.casos, casosComida);
        const comparacion = comparar(pareja.casos, resto, tienePico, fechaDeComida);
        // solo es una «combinación» si cada alimento también se ha tomado sin el otro: si no, no se puede saber cuál influye
        const porSeparado = pareja.claves.map((clave) => (alimentos.get(clave)?.casos ?? []).filter((caso) => !conPareja.has(caso)));
        if (porSeparado.some((casos) => casos.length < 2)) continue;
        const peorPorSeparado = Math.max(...porSeparado.map((casos) => casos.filter(tienePico).length / casos.length));
        const superaLoEsperado = comparacion.fraccion - fraccionEsperada(tienePico) >= DIFERENCIA_MINIMA && comparacion.fraccion - peorPorSeparado >= DIFERENCIA_MINIMA;
        if (esIndicio(comparacion, superaLoEsperado)) indiciosDeParejas.push(redactarIndicio(pareja.nombres, pareja.claves, pareja.casos, comparacion, 'combinaciones'));
        if (!sePuedeComparar(comparacion)) continue;
        comparacionesHechas.push(comparacion.probabilidad);
        if (esPautaClara(comparacion) && superaLoEsperado) {
          candidatasPareja.push({ probabilidadPorAzar: comparacion.probabilidad, recomendacion: redactar(pareja.nombres, pareja.casos, comparacion, 'combinaciones', []), idComida, comidasDelGrupo: pareja.casos, fraccionResto: comparacion.fraccionResto });
        }
      }
    }

    const corte = corteDeAzar(comparacionesHechas);
    // primero las combinaciones; después, lo que siga saliendo mal al quitar las comidas de una pauta ya aceptada
    const aceptadas: CandidataAlimentos[] = [];
    for (const candidata of [...candidatasPareja.sort(porMenorProbabilidad), ...candidatasAlimento.sort(porMenorProbabilidad)]) {
      if (candidata.probabilidadPorAzar > corte) continue;
      const yaExplicada = aceptadas.some((aceptada) => {
        if (aceptada.idComida !== candidata.idComida && aceptada.idComida !== TODAS_LAS_COMIDAS && candidata.idComida !== TODAS_LAS_COMIDAS) return false;
        const comidasDeLaAceptada = new Set(aceptada.comidasDelGrupo);
        const comidasRestantes = candidata.comidasDelGrupo.filter((caso) => !comidasDeLaAceptada.has(caso));
        if (comidasRestantes.length === candidata.comidasDelGrupo.length) return false;
        return comidasRestantes.length < 2 || comidasRestantes.filter(tienePico).length / comidasRestantes.length <= candidata.fraccionResto + DIFERENCIA_MINIMA / 2;
      });
      if (!yaExplicada) aceptadas.push(candidata);
    }
    recomendaciones.push(...aceptadas.map((aceptada) => aceptada.recomendacion));
  }
  // primero las combinaciones (ya son peores que cada alimento por separado); un solo indicio por alimento y ninguno de los que ya tienen recomendación
  const alimentosYaVistos = new Set<string>();
  const indicios = [...indiciosDeParejas.sort(porMenorProbabilidad), ...indiciosDeAlimentos.sort(porMenorProbabilidad)]
    .filter(({ clavesAlimentos, nombres }) => {
      const yaTieneRecomendacion = nombres.some((nombre) => recomendaciones.some((aceptada) => aceptada.titulo.includes(`«${nombre}»`)));
      if (yaTieneRecomendacion || clavesAlimentos.some((clave) => alimentosYaVistos.has(clave))) return false;
      clavesAlimentos.forEach((clave) => alimentosYaVistos.add(clave));
      return true;
    })
    .slice(0, MAXIMO_INDICIOS)
    .map((candidata) => candidata.recomendacion);
  return { recomendaciones, indicios };
}

/** Rutina de cada comida: raciones, espera tras la insulina y actividad después de comer. */
function recomendarHabitosDeComida(comidas: CasoComida[], ajustes: Settings, estaEnPeriodo: EstaEnPeriodo): Recomendacion[] {
  const candidatas: PautaCandidata[] = [];
  const comparacionesHechas: number[] = [];
  const subio = (caso: CasoComida): boolean => caso.hyper;
  const valorables = comidas.filter((caso) => caso.evaluable && caso.hyperEligible);

  for (const [idComida, casosComida] of agruparPorComida(valorables)) {
    const nombreComida = comidaConArticulo(casosComida[casosComida.length - 1].meal);

    const racionesAnotadas = casosComida.filter((caso) => caso.raciones > 0);
    const racionesHabituales = racionesAnotadas.length ? median(racionesAnotadas.map((caso) => caso.raciones)) : 0;
    const conMasRaciones = racionesAnotadas.filter((caso) => caso.raciones > racionesHabituales);
    const porRaciones = comparar(conMasRaciones, racionesAnotadas.filter((caso) => caso.raciones <= racionesHabituales), subio, fechaDeComida);
    // si la pauta de Ajustes ya prevé más raciones que esas, recomendar menos la contradiría
    const racionesPrevistas = planCarbs(ajustes.injections.find((administracion) => administracion.id === idComida)?.plan);
    if (racionesPrevistas <= racionesHabituales && sePuedeComparar(porRaciones)) {
      comparacionesHechas.push(porRaciones.probabilidad);
      if (esPautaClara(porRaciones)) {
        candidatas.push({
          probabilidadPorAzar: porRaciones.probabilidad,
          recomendacion: {
            id: `habitos|raciones|${idComida}`,
            categoria: 'habitos',
            nivel: 'atencion',
            titulo: `Procura no pasar de ${formatearRaciones(racionesHabituales)} raciones en ${nombreComida}`,
            consejo: 'Acércate a las raciones previstas en la pauta. No quites hidratos por tu cuenta: si se queda con hambre, pregunta al equipo médico cómo repartirlos.',
            motivo: `Con más raciones, la glucemia pasó de ${UMBRAL_HIPER} mg/dL en ${deTantas(porRaciones.picos, porRaciones.casos)} comidas; con esas o menos, en ${deTantas(porRaciones.picosResto, porRaciones.casosResto)}.`,
            casos: porRaciones.casos,
            casosEnPeriodo: contarEnPeriodo(conMasRaciones, fechaDeComida, estaEnPeriodo),
            confianza: confianzaDe(porRaciones),
          },
        });
      }
    }

    // solo comidas en las que esperar era razonable: nunca con la glucemia justa o bajando
    const conEsperaPosible = casosComida.filter((caso) => caso.espera !== null && caso.glucemiaPrevia !== null && caso.glucemiaPrevia >= GLUCEMIA_MINIMA_PARA_ESPERAR && !caso.bajandoAntes);
    const sinEspera = conEsperaPosible.filter((caso) => (caso.espera as number) < MINUTOS_DE_ESPERA);
    const conEspera = conEsperaPosible.filter((caso) => (caso.espera as number) >= MINUTOS_DE_ESPERA);
    const porEspera = comparar(sinEspera, conEspera, subio, fechaDeComida);
    if (sePuedeComparar(porEspera)) {
      comparacionesHechas.push(porEspera.probabilidad);
      if (esPautaClara(porEspera) && !conEspera.some((caso) => caso.hypo)) {
        candidatas.push({
          probabilidadPorAzar: porEspera.probabilidad,
          recomendacion: {
            id: `habitos|espera|${idComida}`,
            categoria: 'habitos',
            nivel: 'atencion',
            titulo: `Espera unos ${Math.round(median(conEspera.map((caso) => caso.espera as number)) / 5) * 5} min entre la insulina y ${nombreComida}`,
            consejo: `Solo con ${GLUCEMIA_MINIMA_PARA_ESPERAR} mg/dL o más y sin flecha hacia abajo. Con la glucemia justa o bajando, no esperes.`,
            motivo: `Sin esperar, la glucemia pasó de ${UMBRAL_HIPER} mg/dL en ${deTantas(porEspera.picos, porEspera.casos)} comidas; esperando ${MINUTOS_DE_ESPERA} min o más, en ${deTantas(porEspera.picosResto, porEspera.casosResto)}, sin ninguna bajada.`,
            casos: porEspera.casos + porEspera.casosResto,
            casosEnPeriodo: contarEnPeriodo(sinEspera, fechaDeComida, estaEnPeriodo),
            confianza: confianzaDe(porEspera),
          },
        });
      }
    }

    const conActividad = casosComida.filter((caso) => caso.conActividadDespues);
    const sinActividad = casosComida.filter((caso) => !caso.conActividadDespues);
    const porActividad = comparar(sinActividad, conActividad, subio, fechaDeComida);
    if (sePuedeComparar(porActividad)) {
      comparacionesHechas.push(porActividad.probabilidad);
      const bajadasConActividad = conActividad.filter((caso) => caso.hypo).length;
      if (esPautaClara(porActividad) && bajadasConActividad / conActividad.length <= 0.1) {
        candidatas.push({
          probabilidadPorAzar: porActividad.probabilidad,
          recomendacion: {
            id: `actividad|tras-comida|${idComida}`,
            categoria: 'actividad',
            nivel: 'ok',
            titulo: `Moverse después ${deComida(nombreComida)} viene bien`,
            consejo: 'Intenta que haya más días con algo de actividad en las 2 h siguientes, como un paseo. Mide antes de empezar.',
            motivo: `Con actividad después, la glucemia pasó de ${UMBRAL_HIPER} mg/dL en ${deTantas(porActividad.picosResto, porActividad.casosResto)} comidas; sin ella, en ${deTantas(porActividad.picos, porActividad.casos)}. ${bajadasConActividad ? `Hubo ${bajadasConActividad} bajada${bajadasConActividad > 1 ? 's' : ''} por debajo de ${UMBRAL_HIPO}.` : `No hubo bajadas por debajo de ${UMBRAL_HIPO}.`}`,
            casos: porActividad.casos + porActividad.casosResto,
            casosEnPeriodo: contarEnPeriodo(casosComida, fechaDeComida, estaEnPeriodo),
            confianza: confianzaDe(porActividad),
          },
        });
      }
    }
  }
  return quedarseConLasClaras(candidatas, comparacionesHechas);
}

/** Tramos de glucemia al empezar la actividad. */
const TRAMOS_GLUCEMIA_INICIAL = [
  { desde: UMBRAL_HIPO, hasta: 90 },
  { desde: 90, hasta: 126 },
  { desde: 126, hasta: 181 },
  { desde: 181, hasta: 251 },
];

const FRANJAS_ACTIVIDAD = [
  { nombre: 'por la mañana (antes de las 12:00)', desde: 0, hasta: 720 },
  { nombre: 'a mediodía (12:00–16:00)', desde: 720, hasta: 960 },
  { nombre: 'por la tarde (16:00–20:00)', desde: 960, hasta: 1200 },
  { nombre: 'por la noche (desde las 20:00)', desde: 1200, hasta: Infinity },
];

const huboBajada = (caso: CasoActividad): boolean => caso.primeraBajada !== null;

function recomendarSuplementos(actividades: CasoActividad[], estaEnPeriodo: EstaEnPeriodo): Recomendacion[] {
  const conGlucemia = actividades.filter((caso) => caso.valorable && caso.glucemiaInicial !== null);
  const enTramo = (casos: CasoActividad[], desde: number, hasta: number): CasoActividad[] => casos.filter((caso) => (caso.glucemiaInicial as number) >= desde && (caso.glucemiaInicial as number) < hasta);
  const sinSuplemento = conGlucemia.filter((caso) => !caso.conSuplemento);
  const seRepitenLasBajadas = (casos: CasoActividad[]): boolean => {
    const bajadas = casos.filter(huboBajada);
    return casos.length >= CASOS_MINIMOS && bajadas.length >= PICOS_MINIMOS && new Set(bajadas.map(fechaDeActividad)).size >= DIAS_MINIMOS && bajadas.length / casos.length >= FRACCION_BAJADAS_ACTIVIDAD;
  };

  // los tramos seguidos en los que se repiten las bajadas se cuentan como uno solo
  const tramosConRiesgo: Array<{ desde: number; hasta: number }> = [];
  for (const tramo of TRAMOS_GLUCEMIA_INICIAL) {
    if (!seRepitenLasBajadas(enTramo(sinSuplemento, tramo.desde, tramo.hasta))) continue;
    const anterior = tramosConRiesgo[tramosConRiesgo.length - 1];
    if (anterior?.hasta === tramo.desde && tramo.desde <= UMBRAL_HIPER) anterior.hasta = tramo.hasta;
    else tramosConRiesgo.push({ ...tramo });
  }

  return tramosConRiesgo.map(({ desde, hasta }) => {
    const casos = enTramo(sinSuplemento, desde, hasta);
    const bajadas = casos.filter(huboBajada);
    const conSuplemento = enTramo(
      conGlucemia.filter((caso) => caso.conSuplemento),
      desde,
      hasta,
    );
    const bajadasConSuplemento = conSuplemento.filter(huboBajada).length;
    const hayComparacion = conSuplemento.length >= PICOS_MINIMOS;
    // por encima del rango, un suplemento antes de empezar solo la subiría más
    const empiezaAlta = desde > UMBRAL_HIPER;
    const elSuplementoAyuda = !hayComparacion || bajadasConSuplemento / conSuplemento.length < bajadas.length / casos.length;
    const bajadasTrasAcabar = bajadas.filter((caso) => (caso.primeraBajada as number) > caso.fin);
    const lleganAlAcabar = bajadasTrasAcabar.length > bajadas.length / 2;
    const minutosHastaBajar = median((lleganAlAcabar ? bajadasTrasAcabar : bajadas).map((caso) => (caso.primeraBajada as number) - (lleganAlAcabar ? caso.fin : caso.inicio)));
    const momentoSuplemento = lleganAlAcabar ? `al terminar (en los primeros ${Math.max(10, Math.min(30, Math.round(minutosHastaBajar / 10) * 10))} min)` : 'entre 30 y 15 min antes de empezar';
    const rangoInicial = `entre ${desde} y ${hasta - 1} mg/dL`;
    return {
      id: `actividad|suplemento|${desde}`,
      categoria: 'actividad' as const,
      nivel: 'alerta' as const,
      titulo: elSuplementoAyuda && !empiezaAlta ? `Toma un suplemento ${momentoSuplemento} si la actividad empieza ${rangoInicial}` : `Vigila más la actividad que empieza ${rangoInicial}`,
      consejo: empiezaAlta
        ? 'Aunque empiece alta, después baja: mide a mitad y al terminar, y toma el suplemento que te haya indicado el equipo médico si va bajando.'
        : elSuplementoAyuda
        ? 'La cantidad es la que te haya indicado el equipo médico. Mide antes, a mitad y al terminar.'
        : 'El suplemento que se ha tomado no ha bastado para evitar las bajadas: mide antes, a mitad y al terminar, y coméntalo con el equipo médico.',
      motivo:
        `Sin suplemento, la glucemia bajó de ${UMBRAL_HIPO} mg/dL en ${deTantas(bajadas.length, casos.length)} actividades, unos ${duracionEnTexto(minutosHastaBajar)} después de ${lleganAlAcabar ? 'terminar' : 'empezar'}.` +
        (hayComparacion ? ` Con suplemento, en ${deTantas(bajadasConSuplemento, conSuplemento.length)}.` : ' Aún hay pocas actividades con suplemento para comparar.'),
      casos: casos.length,
      casosEnPeriodo: contarEnPeriodo(casos, fechaDeActividad, estaEnPeriodo),
      confianza: casos.length >= 10 && bajadas.length / casos.length >= 0.5 ? ('alta' as const) : ('media' as const),
    };
  });
}

function recomendarHoraDeActividad(actividades: CasoActividad[], estaEnPeriodo: EstaEnPeriodo): Recomendacion[] {
  const valorables = actividades.filter((caso) => caso.valorable);
  const candidatas: PautaCandidata[] = [];
  const comparacionesHechas: number[] = [];
  const casosDeFranja = (franja: (typeof FRANJAS_ACTIVIDAD)[number]): CasoActividad[] => valorables.filter((caso) => caso.minutoDelDia >= franja.desde && caso.minutoDelDia < franja.hasta);
  const mejorFranja = FRANJAS_ACTIVIDAD.map((franja) => ({ franja, casos: casosDeFranja(franja) }))
    .filter(({ casos }) => casos.length >= CASOS_MINIMOS && casos.filter(huboBajada).length / casos.length <= 0.15)
    .sort((primera, segunda) => segunda.casos.length - primera.casos.length)[0];
  for (const franja of FRANJAS_ACTIVIDAD) {
    const casos = casosDeFranja(franja);
    const comparacion = comparar(casos, valorables.filter((caso) => !casos.includes(caso)), huboBajada, fechaDeActividad);
    if (!sePuedeComparar(comparacion)) continue;
    comparacionesHechas.push(comparacion.probabilidad);
    if (comparacion.picos < PICOS_MINIMOS || comparacion.fraccion < FRACCION_BAJADAS_ACTIVIDAD || comparacion.fraccion - comparacion.fraccionResto < DIFERENCIA_MINIMA) continue;
    candidatas.push({
      probabilidadPorAzar: comparacion.probabilidad,
      recomendacion: {
        id: `actividad|hora|${franja.desde}`,
        categoria: 'actividad',
        nivel: 'alerta',
        titulo: `Haz menos actividad intensa ${franja.nombre}`,
        consejo: mejorFranja ? `Si se puede elegir, ha ido mejor ${mejorFranja.franja.nombre}. Si no, mide más a menudo y lleva hidratos rápidos.` : 'Si no se puede cambiar la hora, hazla más suave, mide más a menudo y lleva hidratos rápidos.',
        motivo: `A esas horas la glucemia bajó de ${UMBRAL_HIPO} mg/dL en ${deTantas(comparacion.picos, comparacion.casos)} actividades; a otras horas, en ${deTantas(comparacion.picosResto, comparacion.casosResto)}.`,
        casos: comparacion.casos,
        casosEnPeriodo: contarEnPeriodo(casos, fechaDeActividad, estaEnPeriodo),
        confianza: confianzaDe(comparacion),
      },
    });
  }
  return quedarseConLasClaras(candidatas, comparacionesHechas);
}

/** ¿Hay más bajadas de madrugada tras una tarde con actividad? Hace falta la serie del sensor: medir de noche solo cuando hay síntomas engañaría. */
function recomendarNocheTrasActividad(dias: DayRecord[], actividades: CasoActividad[], lineaDeTiempo: LineaDeTiempo, estaEnPeriodo: EstaEnPeriodo): Recomendacion[] {
  const fechasConActividadDeTarde = new Set(actividades.filter((caso) => caso.minutoFinDelDia >= 960).map(fechaDeActividad));
  const noches = dias
    .map((dia) => {
      const inicioDelDia = lineaDeTiempo.inicioDelDia(dia.date);
      const lecturas = lineaDeTiempo.entre(inicioDelDia + 1380, inicioDelDia + MINUTOS_DEL_DIA + 420);
      return { fecha: dia.date, valorable: lecturas.length >= LECTURAS_MINIMAS_NOCHE, bajo: lecturas.some((lectura) => lectura.glucemia < UMBRAL_HIPO) };
    })
    .filter((noche) => noche.valorable);
  const trasActividad = noches.filter((noche) => fechasConActividadDeTarde.has(noche.fecha));
  const fechaDeNoche = (noche: (typeof noches)[number]): string => noche.fecha;
  const comparacion = comparar(trasActividad, noches.filter((noche) => !fechasConActividadDeTarde.has(noche.fecha)), (noche) => noche.bajo, fechaDeNoche);
  if (!sePuedeComparar(comparacion) || comparacion.picos < PICOS_MINIMOS || comparacion.probabilidad > 0.05 || comparacion.fraccion - comparacion.fraccionResto < DIFERENCIA_MINIMA) return [];
  return [
    {
      id: 'actividad|noche',
      categoria: 'actividad',
      nivel: 'alerta',
      titulo: 'Vigila la noche cuando haya actividad por la tarde',
      consejo: 'Mide antes de dormir y otra vez de madrugada, y deja activada la alarma del sensor. Pregunta al equipo médico si esos días conviene un suplemento antes de dormir.',
      motivo: `Entre las 23:00 y las 7:00 la glucemia bajó de ${UMBRAL_HIPO} mg/dL en ${deTantas(comparacion.picos, comparacion.casos)} noches tras actividad por la tarde; en las demás, en ${deTantas(comparacion.picosResto, comparacion.casosResto)}.`,
      casos: comparacion.casos,
      casosEnPeriodo: contarEnPeriodo(trasActividad, fechaDeNoche, estaEnPeriodo),
      confianza: confianzaDe(comparacion),
    },
  ];
}

const HORAS_POR_TRAMO = 3;

/** Tramos de 3 h en los que se repiten las bajadas o las subidas. */
function recomendarHoras(dias: DayRecord[], estaEnPeriodo: EstaEnPeriodo): Recomendacion[] {
  const tramos = Array.from({ length: 24 / HORAS_POR_TRAMO }, (_, posicion) => ({ desde: posicion * HORAS_POR_TRAMO * 60, diasConLecturas: 0, fechasBajas: [] as string[], fechasAltas: [] as string[] }));
  for (const dia of dias) {
    const lecturas = lecturasDelDia(dia);
    for (const tramo of tramos) {
      const lecturasTramo = lecturas.filter((lectura) => lectura.minuto >= tramo.desde && lectura.minuto < tramo.desde + HORAS_POR_TRAMO * 60);
      if (!lecturasTramo.length) continue;
      tramo.diasConLecturas++;
      if (lecturasTramo.some((lectura) => lectura.glucemia < UMBRAL_HIPO)) tramo.fechasBajas.push(dia.date);
      if (median(lecturasTramo.map((lectura) => lectura.glucemia)) > UMBRAL_HIPER) tramo.fechasAltas.push(dia.date);
    }
  }
  const nombreTramo = (desde: number): string => `entre las ${formatearHora(desde)} y las ${desde + HORAS_POR_TRAMO * 60 === MINUTOS_DEL_DIA ? '24:00' : formatearHora(desde + HORAS_POR_TRAMO * 60)}`;
  const masFrecuente = (fechas: 'fechasBajas' | 'fechasAltas') => (primero: (typeof tramos)[number], segundo: (typeof tramos)[number]) => segundo[fechas].length / segundo.diasConLecturas - primero[fechas].length / primero.diasConLecturas;
  const recomendacionesBajas = tramos
    .filter((tramo) => tramo.fechasBajas.length >= PICOS_MINIMOS && tramo.fechasBajas.length / tramo.diasConLecturas >= 0.2)
    .sort(masFrecuente('fechasBajas'))
    .slice(0, 2)
    .map((tramo): Recomendacion => ({
      id: `horas|bajas|${tramo.desde}`,
      categoria: 'horas',
      nivel: 'alerta',
      titulo: `Mide ${nombreTramo(tramo.desde)}`,
      consejo: 'Son horas en las que se repiten las bajadas. Ten hidratos rápidos a mano y no empieces ninguna actividad sin medir.',
      motivo: `La glucemia bajó de ${UMBRAL_HIPO} mg/dL a esas horas en ${tramo.fechasBajas.length} de los ${tramo.diasConLecturas} días con lecturas (${porcentaje(tramo.fechasBajas.length / tramo.diasConLecturas)}).`,
      casos: tramo.diasConLecturas,
      casosEnPeriodo: tramo.fechasBajas.filter(estaEnPeriodo).length,
      confianza: tramo.diasConLecturas >= 14 ? 'alta' : 'media',
    }));
  const recomendacionesAltas = tramos
    .filter((tramo) => tramo.fechasAltas.length >= 5 && tramo.fechasAltas.length / tramo.diasConLecturas >= 0.5)
    .sort(masFrecuente('fechasAltas'))
    .slice(0, 1)
    .map((tramo): Recomendacion => ({
      id: `horas|altas|${tramo.desde}`,
      categoria: 'horas',
      nivel: 'atencion',
      titulo: `Revisa qué se come antes de esta franja: ${nombreTramo(tramo.desde)}`,
      consejo: 'La glucemia suele estar alta a esas horas. Mira la comida anterior y si hay picoteo sin anotar; si sigue igual, llévalo a la próxima consulta.',
      motivo: `La glucemia estuvo sobre todo por encima de ${UMBRAL_HIPER} mg/dL en ${tramo.fechasAltas.length} de los ${tramo.diasConLecturas} días con lecturas a esas horas.`,
      casos: tramo.diasConLecturas,
      casosEnPeriodo: tramo.fechasAltas.filter(estaEnPeriodo).length,
      confianza: tramo.diasConLecturas >= 14 ? 'alta' : 'media',
    }));
  return [...recomendacionesBajas, ...recomendacionesAltas];
}

interface Bajada {
  inicio: number;
  fin: number;
  minima: number;
}

/** Lecturas bajas seguidas (con menos de 45 min entre ellas) cuentan como una sola bajada. */
function reunirBajadas(lecturas: Lectura[]): Bajada[] {
  const bajadas: Bajada[] = [];
  let bajadaAbierta: Bajada | null = null;
  for (const lectura of lecturas) {
    if (lectura.glucemia < UMBRAL_HIPO) {
      if (bajadaAbierta && lectura.minuto - bajadaAbierta.fin <= 45) {
        bajadaAbierta.fin = lectura.minuto;
        bajadaAbierta.minima = Math.min(bajadaAbierta.minima, lectura.glucemia);
      } else {
        bajadaAbierta = { inicio: lectura.minuto, fin: lectura.minuto, minima: lectura.glucemia };
        bajadas.push(bajadaAbierta);
      }
    }
  }
  return bajadas;
}

const MINUTOS_DE_REBOTE = 180;

function recomendarTrasBajadas(dias: DayRecord[], lineaDeTiempo: LineaDeTiempo, estaEnPeriodo: EstaEnPeriodo): Recomendacion[] {
  const iniciosDeComida = dias.flatMap((dia) =>
    (dia.meals ?? [])
      .filter((comida) => comida.items?.length)
      .map(minutoDeComida)
      .filter((minuto): minuto is number => minuto !== null)
      .map((minuto) => lineaDeTiempo.inicioDelDia(dia.date) + minuto),
  );
  const fechaDeMinuto = (minuto: number): string => addDays(dias[0].date, Math.floor(minuto / MINUTOS_DEL_DIA));
  // si se come en las horas siguientes, la subida puede ser de la comida y no del rebote
  const bajadas = reunirBajadas(lineaDeTiempo.lecturas).filter((bajada) => !iniciosDeComida.some((inicioComida) => inicioComida >= bajada.inicio - 30 && inicioComida <= bajada.fin + MINUTOS_DE_REBOTE));
  const valorables = bajadas
    .map((bajada) => ({ bajada, posteriores: lineaDeTiempo.entre(bajada.fin + 1, bajada.fin + MINUTOS_DE_REBOTE) }))
    .filter(({ posteriores }) => posteriores.length > 0);
  const conRebote = valorables.filter(({ posteriores }) => posteriores.some((lectura) => lectura.glucemia > UMBRAL_HIPER));
  if (valorables.length < CASOS_MINIMOS || conRebote.length < PICOS_MINIMOS || conRebote.length / valorables.length < FRACCION_MINIMA_CON_PICO) return [];
  return [
    {
      id: 'habitos|rebote',
      categoria: 'habitos',
      nivel: 'atencion',
      titulo: 'Tras tratar una bajada, vuelve a medir a los 15 min antes de tomar más',
      consejo: 'Trata siempre la bajada según tu protocolo. Lo que conviene revisar es si después se toma más de lo que ese protocolo indica.',
      motivo: `Después de ${deTantas(conRebote.length, valorables.length)} bajadas, la glucemia pasó de ${UMBRAL_HIPER} mg/dL en las 3 h siguientes sin que hubiera una comida.`,
      casos: valorables.length,
      casosEnPeriodo: conRebote.filter(({ bajada }) => estaEnPeriodo(fechaDeMinuto(bajada.inicio))).length,
      confianza: valorables.length >= 10 ? 'alta' : 'media',
    },
  ];
}

/** Lo que apunta a la pauta de insulina: se describe y se remite al equipo médico, sin proponer ningún cambio. */
function temasParaElEquipoMedico(entrada: EntradaRecomendaciones, dias: DayRecord[], comidas: CasoComida[], estaEnPeriodo: EstaEnPeriodo): Recomendacion[] {
  const temas: Recomendacion[] = [];
  for (const [idComida, casosComida] of agruparPorComida(comidas)) {
    const conPrevision = casosComida.filter((caso) => caso.desviacionDelModelo !== null);
    if (conPrevision.length < 8) continue;
    const desviacionMediana = median(conPrevision.map((caso) => caso.desviacionDelModelo as number));
    const mismoSentido = conPrevision.filter((caso) => Math.sign(caso.desviacionDelModelo as number) === Math.sign(desviacionMediana)).length;
    if (Math.abs(desviacionMediana) < 30 || mismoSentido / conPrevision.length < 0.7) continue;
    const nombreComida = comidaConArticulo(casosComida[casosComida.length - 1].meal);
    temas.push({
      id: `equipoMedico|modelo|${idComida}`,
      categoria: 'equipoMedico',
      nivel: 'info',
      titulo: `Comenta cómo responde la glucemia después ${deComida(nombreComida)}`,
      consejo: 'Lleva este dato a la próxima consulta. No cambies ninguna dosis por tu cuenta.',
      motivo: `Entre 1 y 3 h después queda ${enteroConSigno(desviacionMediana)} mg/dL (mediana) respecto a lo que prevé el modelo, y va en el mismo sentido en ${deTantas(mismoSentido, conPrevision.length)} comidas.`,
      casos: conPrevision.length,
      casosEnPeriodo: contarEnPeriodo(conPrevision, fechaDeComida, estaEnPeriodo),
      confianza: conPrevision.length >= 15 ? 'alta' : 'media',
    });
  }
  const primeraFecha = dias[0].date;
  const ultimaFecha = dias[dias.length - 1].date;
  const noches = analyzeNights(dias, primeraFecha, ultimaFecha, entrada.ajustes, entrada.alimentos);
  const nochesEnPeriodo = noches.nights.filter((noche) => estaEnPeriodo(noche.date)).length;
  // una única bajada nocturna no es una pauta: ya sale en lo ocurrido en el periodo
  const soloUnaBajada = noches.hypoNights === 1 && !noches.vlowNights;
  findingsOf(soloUnaBajada ? { ...noches, hypoNights: 0 } : noches)
    .filter((hallazgo) => hallazgo.level !== 'info' && noches.nights.length >= CASOS_MINIMOS)
    .forEach((hallazgo, posicion) =>
      temas.push({
        id: `equipoMedico|noche|${posicion}`,
        categoria: 'equipoMedico',
        nivel: hallazgo.level,
        titulo: 'Comenta cómo van las noches',
        consejo: 'El detalle está en Registro → Informe.',
        motivo: hallazgo.text,
        casos: noches.nights.length,
        casosEnPeriodo: nochesEnPeriodo,
        confianza: noches.nights.length >= 14 ? 'alta' : 'media',
      }),
    );
  return temas;
}

/* ---------------- lo ocurrido en el periodo ---------------- */

const fechaCorta = (fecha: string): string => textoAFecha(fecha).toLocaleDateString('es-ES', { day: 'numeric', month: 'short' });

function describirPeriodo(entrada: EntradaRecomendaciones, dias: DayRecord[], lineaDeTiempo: LineaDeTiempo, actividades: CasoActividad[]): { hechos: HechoDelPeriodo[]; conDatos: boolean } {
  const { rango, periodo } = entrada;
  const inicioPeriodo = lineaDeTiempo.inicioDelDia(rango.from);
  const lecturas = lineaDeTiempo.entre(inicioPeriodo, lineaDeTiempo.inicioDelDia(rango.to) + MINUTOS_DEL_DIA);
  if (!lecturas.length) return { hechos: [], conDatos: false };
  const hechos: HechoDelPeriodo[] = [];
  const cuando = (minuto: number): string => {
    const hora = `las ${formatearHora(((minuto % MINUTOS_DEL_DIA) + MINUTOS_DEL_DIA) % MINUTOS_DEL_DIA)}`;
    return periodo === 'dia' ? `a ${hora}` : `el ${fechaCorta(addDays(dias[0].date, Math.floor(minuto / MINUTOS_DEL_DIA)))} a ${hora}`;
  };
  const enRango = lecturas.filter((lectura) => lectura.glucemia >= UMBRAL_HIPO && lectura.glucemia <= UMBRAL_HIPER).length / lecturas.length;
  const bajadas = reunirBajadas(lecturas);
  hechos.push({
    nivel: bajadas.length ? 'info' : enRango >= 0.7 ? 'ok' : 'info',
    texto: `${porcentaje(enRango)} de las ${lecturas.length} lecturas en rango (${UMBRAL_HIPO}–${UMBRAL_HIPER} mg/dL) y ${bajadas.length === 0 ? 'ninguna bajada' : bajadas.length === 1 ? 'una bajada' : `${bajadas.length} bajadas`} por debajo de ${UMBRAL_HIPO}.`,
  });
  const bajadasImportantes = bajadas.filter((bajada) => bajada.minima < UMBRAL_HIPO_IMPORTANTE);
  if (bajadasImportantes.length) {
    const peor = bajadasImportantes.reduce((masBaja, bajada) => (bajada.minima < masBaja.minima ? bajada : masBaja));
    hechos.push({ nivel: 'alerta', texto: `Hubo ${bajadasImportantes.length === 1 ? 'una bajada' : `${bajadasImportantes.length} bajadas`} por debajo de ${UMBRAL_HIPO_IMPORTANTE} mg/dL (la menor, ${Math.round(peor.minima)} ${cuando(peor.inicio)}). Cuéntaselo al equipo médico.` });
  }
  if (periodo === 'dia') {
    for (const bajada of bajadas.filter((candidata) => candidata.minima >= UMBRAL_HIPO_IMPORTANTE).slice(0, 3)) {
      const actividadPrevia = actividades.find((caso) => bajada.inicio >= caso.inicio && bajada.inicio <= caso.fin + MINUTOS_TRAS_ACTIVIDAD);
      const comidaPrevia = dias
        .find((dia) => dia.date === rango.from)
        ?.meals.map((comida) => ({ nombre: comida.name, minuto: comida.items.length ? minutoDeComida(comida) : null }))
        .filter((comida) => comida.minuto !== null && inicioPeriodo + comida.minuto <= bajada.inicio && inicioPeriodo + comida.minuto >= bajada.inicio - WINDOW_MIN)
        .pop();
      const contexto = actividadPrevia ? `, durante o después de ${actividadPrevia.tipo.toLowerCase()}` : comidaPrevia ? `, tras ${comidaConArticulo(comidaPrevia.nombre)}` : '';
      hechos.push({ nivel: 'atencion', texto: `Bajó a ${Math.round(bajada.minima)} mg/dL ${cuando(bajada.inicio)}${contexto}.` });
    }
    const maxima = lecturas.reduce((masAlta, lectura) => (lectura.glucemia > masAlta.glucemia ? lectura : masAlta));
    if (maxima.glucemia > UMBRAL_HIPER_IMPORTANTE) hechos.push({ nivel: 'atencion', texto: `Llegó a ${Math.round(maxima.glucemia)} mg/dL ${cuando(maxima.minuto)}. Si se mantiene así de alta, sigue la pauta de tu equipo médico (corrección, cetonas).` });
  }
  const actividadesPeriodo = actividades.filter((caso) => caso.fecha >= rango.from && caso.fecha <= rango.to && caso.glucemiaInicial !== null);
  const empezadasBajas = actividadesPeriodo.filter((caso) => (caso.glucemiaInicial as number) < GLUCEMIA_MINIMA_EJERCICIO && !caso.conSuplemento);
  if (empezadasBajas.length) {
    hechos.push({
      nivel: 'atencion',
      texto: `${empezadasBajas.length === 1 ? 'Una actividad empezó' : `${empezadasBajas.length} actividades empezaron`} con menos de ${GLUCEMIA_MINIMA_EJERCICIO} mg/dL y sin suplemento. Como referencia general, las guías pediátricas aconsejan tomar hidratos y empezar a partir de ${GLUCEMIA_MINIMA_EJERCICIO}.`,
    });
  }
  const empezadasAltas = actividadesPeriodo.filter((caso) => (caso.glucemiaInicial as number) > GLUCEMIA_CETONAS_EJERCICIO);
  if (empezadasAltas.length) {
    hechos.push({
      nivel: 'atencion',
      texto: `${empezadasAltas.length === 1 ? 'Una actividad empezó' : `${empezadasAltas.length} actividades empezaron`} con más de ${GLUCEMIA_CETONAS_EJERCICIO} mg/dL. Como referencia general, las guías pediátricas aconsejan medir las cetonas antes de hacer ejercicio.`,
    });
  }
  return { hechos, conDatos: true };
}

function detectarDatosQueFaltan(dias: DayRecord[], comidas: CasoComida[], actividades: CasoActividad[], ajustes: Settings): string[] {
  const faltan: string[] = [];
  const comidasValoradas = comidas.filter((caso) => caso.evaluable).length;
  if (comidas.length && comidasValoradas / comidas.length < 0.7) faltan.push('una glucemia entre 1 y 3 h después de cada comida, o el CSV del sensor');
  const comidasConAlimentosSinHora = dias.reduce((suma, dia) => suma + (dia.meals ?? []).filter((comida) => comida.items?.length && minutoDeComida(comida) === null).length, 0);
  if (comidasConAlimentosSinHora) faltan.push(`la hora de las comidas (falta en ${comidasConAlimentosSinHora})`);
  const actividadesSinGlucemia = actividades.filter((caso) => caso.glucemiaInicial === null).length;
  if (actividadesSinGlucemia) faltan.push(`la glucemia al empezar la actividad (falta en ${actividadesSinGlucemia})`);
  const actividadesSinLecturas = actividades.filter((caso) => caso.glucemiaInicial !== null && caso.glucemiaInicial >= UMBRAL_HIPO && !caso.valorable).length;
  if (actividadesSinLecturas) faltan.push(`la glucemia al terminar la actividad (falta en ${actividadesSinLecturas})`);
  if (!ajustes.isf) faltan.push('el factor de sensibilidad en Ajustes, que necesita el modelo predictivo');
  return faltan;
}

/* ---------------- entrada principal ---------------- */

/** Desde qué fecha se aprende para un periodo: el propio periodo y, como mínimo, los últimos DIAS_DE_APRENDIZAJE días hasta su final. */
export function rangoDeAprendizaje(rango: DateRange, hoy: string): DateRange {
  const hasta = rango.to < hoy ? rango.to : hoy;
  const desdeMinimo = addDays(hasta, -(DIAS_DE_APRENDIZAJE - 1));
  return { from: rango.from < desdeMinimo ? rango.from : desdeMinimo, to: hasta };
}

const PRIORIDAD_NIVEL: Record<Level, number> = { alerta: 0, atencion: 1, ok: 2, info: 3 };

export function construirRecomendaciones(entrada: EntradaRecomendaciones): ResumenRecomendaciones {
  const dias = entrada.registros.filter((dia) => dia.date <= entrada.rango.to).sort((primero, segundo) => primero.date.localeCompare(segundo.date));
  if (!dias.length) return { hechos: [], delPeriodo: [], otrasAprendidas: [], comidasValoradas: 0, actividadesValoradas: 0, diasConDatos: 0, periodoConDatos: false, indiciosDeAlimentos: [], avisosSinHidratos: [], comidasConAlimentos: 0, datosQueFaltan: [] };

  const estaEnPeriodo: EstaEnPeriodo = (fecha) => fecha >= entrada.rango.from && fecha <= entrada.rango.to;
  const lineaDeTiempo = new LineaDeTiempo(dias);
  const comidas = reunirComidas(entrada, dias, lineaDeTiempo);
  const actividades = reunirActividades(dias, lineaDeTiempo);
  const { hechos, conDatos } = describirPeriodo(entrada, dias, lineaDeTiempo, actividades);

  const conHidratos = clavesConHidratos(comidas);
  const deAlimentos = recomendarAlimentos(comidas, conHidratos, estaEnPeriodo);
  const todas = [
    ...deAlimentos.recomendaciones,
    ...recomendarSuplementos(actividades, estaEnPeriodo),
    ...recomendarHoraDeActividad(actividades, estaEnPeriodo),
    ...recomendarNocheTrasActividad(dias, actividades, lineaDeTiempo, estaEnPeriodo),
    ...recomendarHabitosDeComida(comidas, entrada.ajustes, estaEnPeriodo),
    ...recomendarTrasBajadas(dias, lineaDeTiempo, estaEnPeriodo),
    ...recomendarHoras(dias, estaEnPeriodo),
    ...temasParaElEquipoMedico(entrada, dias, comidas, estaEnPeriodo),
  ];
  const seleccionadas = ORDEN_CATEGORIAS.flatMap((categoria) =>
    todas
      .filter((recomendacion) => recomendacion.categoria === categoria)
      .sort((primera, segunda) => Number(segunda.casosEnPeriodo > 0) - Number(primera.casosEnPeriodo > 0) || PRIORIDAD_NIVEL[primera.nivel] - PRIORIDAD_NIVEL[segunda.nivel])
      .slice(0, MAXIMO_POR_CATEGORIA),
  );
  return {
    hechos,
    delPeriodo: conDatos ? seleccionadas.filter((recomendacion) => recomendacion.casosEnPeriodo > 0) : [],
    otrasAprendidas: conDatos ? seleccionadas.filter((recomendacion) => recomendacion.casosEnPeriodo === 0) : seleccionadas,
    comidasValoradas: comidas.filter((caso) => caso.evaluable).length,
    actividadesValoradas: actividades.filter((caso) => caso.valorable).length,
    diasConDatos: dias.filter((dia) => lecturasDelDia(dia).length > 0).length,
    periodoConDatos: conDatos,
    indiciosDeAlimentos: deAlimentos.indicios,
    avisosSinHidratos: avisarDeAlimentosSinHidratos(comidas, conHidratos, estaEnPeriodo),
    comidasConAlimentos: dias.reduce((suma, dia) => suma + (dia.meals ?? []).filter((comida) => comida.items?.some((alimento) => alimento.name?.trim())).length, 0),
    datosQueFaltan: detectarDatosQueFaltan(dias, comidas, actividades, entrada.ajustes),
  };
}
