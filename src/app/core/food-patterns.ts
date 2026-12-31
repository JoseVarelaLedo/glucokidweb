/**
 * Alimentos que se repiten antes de picos de glucemia (hiper o hipo).
 *
 * Cálculo puro. Para cada comida con alimentos y hora se miran las 4 h siguientes (sin pasar de la comida siguiente) y se anota si la
 * glucemia superó UMBRAL_HIPER o bajó de UMBRAL_HIPO. Después, para cada alimento (y grupo de alimentos) se compara cómo salen las comidas que lo
 * llevan frente a las que no. Solo se señala un alimento si se repite lo bastante y la diferencia no se explica por azar:
 * es una pista para revisar con calma, no una causa demostrada.
 *
 * Se señalan los alimentos con hidratos y las parejas de ellos. Los que no tienen hidratos anotados (unas judías verdes, un filete) no suben la
 * glucemia por sí solos: si coinciden con picos solo se avisa de mirar con qué se combinan y a qué horas llegan.
 */
import { UMBRAL_HIPER, UMBRAL_HIPO } from './evolution';
import { Food, DayRecord, Meal } from './models';
import { findFood, formatearHora, horaAMinutos, tieneHidratosAnotados } from './predict';
import { corteDeAzar, probabilidadPorAzar } from './probabilidad-por-azar';

/** Ventana tras la comida (min) y margen inicial: la subida de la propia comida no se nota antes. */
export const WINDOW_MIN = 240;
export const SKIP_FIRST_MIN = 30;
/** Ventana mínima para poder valorar una comida (min). */
export const MIN_WINDOW = 60;
/** Veces mínimas que debe aparecer un alimento, en cuántos días distintos y con cuántos picos. */
export const MIN_APPEARANCES = 4;
export const MIN_DAYS = 3;
export const MIN_EVENTS = 3;
/** Comidas mínimas «sin ese alimento» para poder comparar. */
export const MIN_OTHERS = 4;
/** Fracción mínima de comidas con pico para señalar un alimento. */
export const MIN_RATE = 0.5;
/** z de la cota inferior de Wilson (≈ 90 % a una cola). */
const Z_WILSON = 1.28;
const MAX_FINDINGS = 6;
const MAXIMO_COMBINACIONES = 3;
const MAXIMO_AVISOS_SIN_HIDRATOS = 2;
/** Veces que cada alimento de una pareja se ha tomado sin el otro, como mínimo: si no, no se sabe cuál influye. */
const VECES_MINIMAS_POR_SEPARADO = 2;
/** Diferencia mínima entre la pareja y el peor de los dos alimentos por separado. */
const DIFERENCIA_MINIMA_DE_LA_PAREJA = 0.2;
const MAXIMO_AVISOS_POR_PREVISION = 3;
const MINUTOS_DE_REDONDEO = 30;
const MAXIMO_INTERVALOS = 3;

export type Outcome = 'hiper' | 'hipo';

export interface AlimentoDeComida {
  key: string;
  label: string;
  conHidratos: boolean;
  enCatalogo: boolean;
}

export interface Episode {
  date: string;
  /** Minuto en que empieza la comida. */
  t: number;
  meal: string;
  foods: AlimentoDeComida[];
  /** Grupos de los alimentos con hidratos. */
  groups: string[];
  /** Hubo alguna lectura valorable en la ventana. */
  evaluable: boolean;
  hyper: boolean;
  hypo: boolean;
  /** Minuto del día (más de 1440 si ya es de madrugada) de la lectura más alta si hubo hiper, y de la más baja si hubo hipo. */
  minutoDelMaximo: number | null;
  minutoDelMinimo: number | null;
  /** Se puede atribuir una hiper a la comida (no había ya hiper antes de comer). */
  hyperEligible: boolean;
  /** Se puede atribuir una hipo a la comida (no había hipo antes, ni ejercicio en la ventana). */
  hypoEligible: boolean;
}

export interface FoodFinding {
  outcome: Outcome;
  scope: 'alimento' | 'grupo' | 'combinacion' | 'sinHidratos';
  name: string;
  /** Alimentos a los que se refiere (vacío en los grupos). */
  clavesAlimentos: string[];
  /** Horas en las que se registraron los picos, por comida. */
  intervalos: IntervaloDePicos[];
  /** Comidas con ese alimento valoradas, días distintos y cuántas acabaron en pico. */
  n: number;
  days: number;
  events: number;
  rate: number;
  /** Fracción de pico en las demás comidas. */
  others: number;
  text: string;
}

export interface IntervaloDePicos {
  comida: string;
  desde: number;
  hasta: number;
}

export interface FoodPatterns {
  findings: FoodFinding[];
  /** Comidas con alimentos que se han podido valorar. */
  episodes: number;
  days: number;
  hyper: number;
  hypo: number;
  /** Se usó la serie continua del sensor en algún día. */
  usedSensor: boolean;
}

const norm = (texto: string): string =>
  texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

interface Pt {
  t: number;
  g: number;
}

function readingsOf(dia: DayRecord): { pts: Pt[]; sensor: boolean; activities: Array<[number, number]> } {
  const puntos: Pt[] = [];
  const add = (time: string | null | undefined, valor: number | null | undefined) => {
    const minuto = horaAMinutos(time);
    if (minuto !== null && typeof valor === 'number' && Number.isFinite(valor) && valor > 0) puntos.push({ t: minuto, g: valor });
  };
  for (const comida of dia.meals ?? []) {
    add(comida.before?.time, comida.before?.value);
    add(comida.after?.time, comida.after?.value);
  }
  for (const medicionExtra of dia.extras ?? []) add(medicionExtra.time, medicionExtra.value);
  for (const actividad of dia.activities ?? []) {
    add(actividad.start, actividad.before?.value);
    add(actividad.end, actividad.after?.value);
  }
  const serieSensor = dia.sensor;
  let sensor = false;
  if (Array.isArray(serieSensor)) {
    for (let indice = 0; indice + 1 < serieSensor.length; indice += 2) {
      if (Number.isFinite(serieSensor[indice]) && Number.isFinite(serieSensor[indice + 1]) && serieSensor[indice + 1] > 0) {
        puntos.push({ t: serieSensor[indice], g: serieSensor[indice + 1] });
        sensor = true;
      }
    }
  }
  const activities: Array<[number, number]> = [];
  for (const actividad of dia.activities ?? []) {
    const minutoInicio = horaAMinutos(actividad.start);
    if (minutoInicio === null) continue;
    const minutoFin = horaAMinutos(actividad.end);
    activities.push([minutoInicio, minutoFin !== null && minutoFin >= minutoInicio ? minutoFin : minutoInicio + 60]);
  }
  return { pts: puntos, sensor, activities };
}

/** Una entrada por comida con alimentos y hora. */
export function buildEpisodes(days: DayRecord[], foods: Food[]): { episodes: Episode[]; usedSensor: boolean } {
  const out: Episode[] = [];
  let usedSensor = false;
  for (const day of days) {
    const { pts: puntos, sensor, activities } = readingsOf(day);
    if (sensor) usedSensor = true;
    const starts = (day.meals ?? [])
      .map((comida) => horaAMinutos(comida.foodTime) ?? horaAMinutos(comida.before?.time))
      .filter((minuto): minuto is number => minuto !== null)
      .sort((primero, segundo) => primero - segundo);
    for (const comida of day.meals ?? []) {
      const alimentosAnotados = (comida.items ?? []).filter((alimento) => (alimento.name ?? '').trim().length >= 2);
      if (!alimentosAnotados.length) continue;
      const minutoInicio = horaAMinutos(comida.foodTime) ?? horaAMinutos(comida.before?.time);
      if (minutoInicio === null) continue;

      const alimentosPorClave = new Map<string, AlimentoDeComida>();
      const groups = new Set<string>();
      for (const alimentoAnotado of alimentosAnotados) {
        const nombreAnotado = alimentoAnotado.name.trim();
        const alimentoCatalogo = findFood(nombreAnotado, foods);
        const label = alimentoCatalogo ? alimentoCatalogo.name : nombreAnotado;
        const key = norm(label);
        if (!key) continue;
        const conHidratos = tieneHidratosAnotados(alimentoAnotado, foods);
        const repetido = alimentosPorClave.get(key);
        if (repetido) repetido.conHidratos ||= conHidratos;
        else alimentosPorClave.set(key, { key, label, conHidratos, enCatalogo: !!alimentoCatalogo });
        if (alimentoCatalogo?.group && conHidratos) groups.add(alimentoCatalogo.group);
      }
      const alimentosComida = [...alimentosPorClave.values()];
      if (!alimentosComida.length) continue;

      // la ventana termina en la comida siguiente (su subida ya no es de esta)
      const next = starts.find((minutoComida) => minutoComida > minutoInicio + 5);
      const end = Math.min(minutoInicio + WINDOW_MIN, next ?? Infinity);
      const inWin = puntos.filter((punto) => punto.t >= minutoInicio + SKIP_FIRST_MIN && punto.t < end);
      const evaluable = end - minutoInicio >= MIN_WINDOW && inWin.length > 0;
      const glucosaPrevia = comida.before?.value;
      const hyperEligible = !(typeof glucosaPrevia === 'number' && glucosaPrevia > UMBRAL_HIPER);
      const withActivity = activities.some(([inicioActividad, finActividad]) => inicioActividad < end && finActividad > minutoInicio - 30);
      const hypoEligible = !(typeof glucosaPrevia === 'number' && glucosaPrevia < UMBRAL_HIPO) && !withActivity;
      const lecturasAltas = evaluable ? inWin.filter((punto) => punto.g > UMBRAL_HIPER) : [];
      const lecturasBajas = evaluable ? inWin.filter((punto) => punto.g < UMBRAL_HIPO) : [];
      out.push({
        date: day.date,
        t: minutoInicio,
        meal: comida.name,
        foods: alimentosComida,
        groups: [...groups],
        evaluable,
        hyper: lecturasAltas.length > 0,
        hypo: lecturasBajas.length > 0,
        minutoDelMaximo: lecturasAltas.length ? lecturasAltas.reduce((masAlta, punto) => (punto.g > masAlta.g ? punto : masAlta)).t : null,
        minutoDelMinimo: lecturasBajas.length ? lecturasBajas.reduce((masBaja, punto) => (punto.g < masBaja.g ? punto : masBaja)).t : null,
        hyperEligible,
        hypoEligible,
      });
    }
  }
  return { episodes: out, usedSensor };
}

/** Cota inferior de Wilson de una proporción (k de n). */
export function wilsonLower(exitos: number, total: number, valorZ = Z_WILSON): number {
  if (total <= 0) return 0;
  const proporcion = exitos / total;
  const valorZCuadrado = valorZ * valorZ;
  return (proporcion + valorZCuadrado / (2 * total) - valorZ * Math.sqrt((proporcion * (1 - proporcion)) / total + valorZCuadrado / (4 * total * total))) / (1 + valorZCuadrado / total);
}

/* ---------------- alimentos con y sin hidratos, y horas de los picos ---------------- */

/** Alimentos que se han anotado con hidratos en alguna comida. */
export const clavesConHidratos = (episodios: Episode[]): Set<string> =>
  new Set(episodios.flatMap((episodio) => episodio.foods.filter((alimento) => alimento.conHidratos).map((alimento) => alimento.key)));

const tienePico = (episodio: Episode, tipoPico: Outcome): boolean => (tipoPico === 'hiper' ? episodio.hyper : episodio.hypo);
const llevaAlimento = (episodio: Episode, clave: string): boolean => episodio.foods.some((alimento) => alimento.key === clave);
const listaDeNombres = (nombres: string[]): string => {
  const entreComillas = nombres.map((nombre) => `«${nombre}»`);
  return entreComillas.length < 2 ? entreComillas.join('') : `${entreComillas.slice(0, -1).join(', ')} y ${entreComillas[entreComillas.length - 1]}`;
};

/** Entre qué horas se registraron los picos de esas comidas, redondeado a medias horas. Con varias comidas, un intervalo por cada una (las que más picos tienen). */
export function intervalosDePicos(episodios: Episode[], tipoPico: Outcome): IntervaloDePicos[] {
  const minutosPorComida = new Map<string, number[]>();
  for (const episodio of episodios) {
    const minutoDelPico = tipoPico === 'hiper' ? episodio.minutoDelMaximo : episodio.minutoDelMinimo;
    if (minutoDelPico === null) continue;
    minutosPorComida.set(episodio.meal, [...(minutosPorComida.get(episodio.meal) ?? []), minutoDelPico]);
  }
  return [...minutosPorComida]
    .sort(([, primeros], [, segundos]) => segundos.length - primeros.length)
    .slice(0, MAXIMO_INTERVALOS)
    .map(([comida, minutos]) => {
      const desde = Math.floor(Math.min(...minutos) / MINUTOS_DE_REDONDEO) * MINUTOS_DE_REDONDEO;
      const hasta = Math.ceil(Math.max(...minutos) / MINUTOS_DE_REDONDEO) * MINUTOS_DE_REDONDEO;
      return { comida, desde, hasta: Math.max(hasta, desde + MINUTOS_DE_REDONDEO) };
    })
    .sort((primero, segundo) => primero.desde - segundo.desde);
}

/** «entre las 14:30 y las 16:00 (comida)». */
export function describirIntervalos(intervalos: IntervaloDePicos[]): string {
  if (!intervalos.length) return 'en las 4 h siguientes';
  const textos = intervalos.map((intervalo) => `entre las ${formatearHora(intervalo.desde)} y las ${formatearHora(intervalo.hasta)} (${intervalo.comida.trim().toLowerCase()})`);
  return textos.length < 2 ? textos[0] : `${textos.slice(0, -1).join(', ')} y ${textos[textos.length - 1]}`;
}

const redactarAvisoSinHidratos = (nombre: string, enCatalogo: boolean, tipoPico: Outcome, intervalos: IntervaloDePicos[]): string =>
  `«${nombre}» no tiene hidratos anotados, pero vigila por si su interacción combinada con otros alimentos está afectando a la glucemia y a ` +
  `${tipoPico === 'hiper' ? 'los picos' : 'las bajadas'} que se registran ${describirIntervalos(intervalos)}.` +
  (enCatalogo ? '' : ' Si en realidad los tiene, anota sus raciones.');

/** Aviso de un alimento sin hidratos anotados, a partir de las comidas que lo llevan. */
export function avisoSinHidratos(clave: string, nombre: string, episodiosConAlimento: Episode[], tipoPico: Outcome): string {
  const enCatalogo = episodiosConAlimento.some((episodio) => episodio.foods.some((alimento) => alimento.key === clave && alimento.enCatalogo));
  return redactarAvisoSinHidratos(nombre, enCatalogo, tipoPico, intervalosDePicos(episodiosConAlimento, tipoPico));
}

/**
 * Con qué alimentos con hidratos coincide en los picos, y cómo sale el más frecuente con él y sin él. Es una descripción de lo anotado: no se prueba
 * si la diferencia es casualidad, por eso se dan los casos y no una conclusión.
 */
export function detalleDeAcompanantes(claveSinHidratos: string, episodios: Episode[], conHidratos: Set<string>, tipoPico: Outcome): string {
  const vecesPorAcompanante = new Map<string, { clave: string; nombre: string; veces: number }>();
  for (const episodio of episodios) {
    if (!tienePico(episodio, tipoPico) || !llevaAlimento(episodio, claveSinHidratos)) continue;
    for (const alimento of episodio.foods) {
      if (!conHidratos.has(alimento.key)) continue;
      const acompanante = vecesPorAcompanante.get(alimento.key) ?? { clave: alimento.key, nombre: alimento.label, veces: 0 };
      acompanante.veces++;
      vecesPorAcompanante.set(alimento.key, acompanante);
    }
  }
  const masFrecuentes = [...vecesPorAcompanante.values()].sort((primero, segundo) => segundo.veces - primero.veces).slice(0, 2);
  if (!masFrecuentes.length) return '';
  const principal = masFrecuentes[0];
  const conAcompanante = episodios.filter((episodio) => llevaAlimento(episodio, principal.clave));
  const juntos = conAcompanante.filter((episodio) => llevaAlimento(episodio, claveSinHidratos));
  const sinEl = conAcompanante.filter((episodio) => !llevaAlimento(episodio, claveSinHidratos));
  const contarPicos = (grupo: Episode[]): string => `${grupo.filter((episodio) => tienePico(episodio, tipoPico)).length} de ${grupo.length}`;
  const comparacion =
    juntos.length >= VECES_MINIMAS_POR_SEPARADO && sinEl.length >= VECES_MINIMAS_POR_SEPARADO
      ? ` «${principal.nombre}» acabó en ${tipoPico === 'hiper' ? 'pico' : 'bajada'} en ${contarPicos(juntos)} comidas con este alimento y en ${contarPicos(sinEl)} sin él.`
      : '';
  return ` En ${tipoPico === 'hiper' ? 'esos picos' : 'esas bajadas'} iba sobre todo con ${listaDeNombres(masFrecuentes.map((acompanante) => acompanante.nombre))}.${comparacion}`;
}

/* ---------------- patrones ---------------- */

interface Tally {
  label: string;
  n: number;
  events: number;
  dates: Set<string>;
}

const porcentaje = (fraccion: number): string => `${Math.round(fraccion * 100)} %`;

const describirPico = (tipoPico: Outcome): string => (tipoPico === 'hiper' ? `superó ${UMBRAL_HIPER} mg/dL` : `bajó de ${UMBRAL_HIPO} mg/dL`);

function analyze(episodes: Episode[], outcome: Outcome, scope: 'alimento' | 'grupo' | 'sinHidratos'): FoodFinding[] {
  const conHidratos = clavesConHidratos(episodes);
  const eligible = episodes.filter((episodio) => episodio.evaluable && (outcome === 'hiper' ? episodio.hyperEligible : episodio.hypoEligible));
  const huboPico = (episodio: Episode) => tienePico(episodio, outcome);
  const totalElegibles = eligible.length;
  const totalConPico = eligible.filter(huboPico).length;
  const tally = new Map<string, Tally>();
  for (const episodio of eligible) {
    const items = scope === 'grupo' ? episodio.groups.map((grupo) => ({ key: norm(grupo), label: grupo })) : episodio.foods.filter((alimento) => conHidratos.has(alimento.key) === (scope === 'alimento'));
    for (const elemento of items) {
      const recuento = tally.get(elemento.key) ?? { label: elemento.label, n: 0, events: 0, dates: new Set<string>() };
      recuento.n++;
      if (huboPico(episodio)) recuento.events++;
      recuento.dates.add(episodio.date);
      tally.set(elemento.key, recuento);
    }
  }
  const out: FoodFinding[] = [];
  for (const [clave, recuento] of tally) {
    if (recuento.n < MIN_APPEARANCES || recuento.dates.size < MIN_DAYS || recuento.events < MIN_EVENTS) continue;
    if (totalElegibles - recuento.n < MIN_OTHERS) continue;
    const rate = recuento.events / recuento.n;
    const others = (totalConPico - recuento.events) / (totalElegibles - recuento.n);
    if (rate < MIN_RATE || wilsonLower(recuento.events, recuento.n) <= others) continue;
    const conElAlimento = scope === 'grupo' ? [] : eligible.filter((episodio) => llevaAlimento(episodio, clave));
    const intervalos = intervalosDePicos(conElAlimento, outcome);
    const descripcionPico = describirPico(outcome);
    const datosDeLasComidas = `está en ${recuento.n} comidas de ${recuento.dates.size} días y en ${recuento.events} de ellas (${porcentaje(rate)}) la glucemia ${descripcionPico} en las 4 h siguientes, frente al ${porcentaje(others)} de las demás comidas.`;
    const encabezado = scope === 'grupo' ? `Grupo «${recuento.label}»` : `«${recuento.label}»`;
    out.push({
      outcome,
      scope,
      name: recuento.label,
      clavesAlimentos: scope === 'grupo' ? [] : [clave],
      intervalos,
      n: recuento.n,
      days: recuento.dates.size,
      events: recuento.events,
      rate,
      others,
      text:
        scope === 'sinHidratos'
          ? `${avisoSinHidratos(clave, recuento.label, conElAlimento, outcome)} E${datosDeLasComidas.slice(1)}${detalleDeAcompanantes(clave, eligible, conHidratos, outcome)}`
          : `${encabezado} ${datosDeLasComidas} ` +
            (intervalos.length ? `${outcome === 'hiper' ? 'Los picos' : 'Las bajadas'} se registraron ${describirIntervalos(intervalos)}. ` : '') +
            (outcome === 'hiper'
              ? 'Puede influir la cantidad, con qué se combina o la dosis: conviene revisarlo con el equipo médico.'
              : 'Puede influir la cantidad o la dosis: conviene revisarlo con el equipo médico y tener a mano hidratos rápidos.'),
    });
  }
  // los más claros primero (cota inferior de la proporción)
  return out.sort((primero, segundo) => wilsonLower(segundo.events, segundo.n) - wilsonLower(primero.events, primero.n) || segundo.n - primero.n);
}

/**
 * Parejas de alimentos con hidratos que salen peor que cada uno por separado. Al haber muchas parejas posibles, además de los mínimos de los
 * alimentos se exige que la diferencia pase la corrección por comparaciones múltiples (`corteDeAzar`).
 */
function analizarCombinaciones(episodes: Episode[], tipoPico: Outcome): FoodFinding[] {
  const conHidratos = clavesConHidratos(episodes);
  const valorables = episodes.filter((episodio) => episodio.evaluable && (tipoPico === 'hiper' ? episodio.hyperEligible : episodio.hypoEligible));
  const parejas = new Map<string, { alimentos: [AlimentoDeComida, AlimentoDeComida]; juntos: Episode[] }>();
  for (const episodio of valorables) {
    const alimentos = episodio.foods.filter((alimento) => conHidratos.has(alimento.key)).sort((primero, segundo) => primero.key.localeCompare(segundo.key));
    alimentos.forEach((alimento, posicion) => {
      for (const acompanante of alimentos.slice(posicion + 1)) {
        const clavePareja = `${alimento.key}+${acompanante.key}`;
        const pareja = parejas.get(clavePareja) ?? { alimentos: [alimento, acompanante] as [AlimentoDeComida, AlimentoDeComida], juntos: [] };
        pareja.juntos.push(episodio);
        parejas.set(clavePareja, pareja);
      }
    });
  }
  const contarPicos = (grupo: Episode[]): number => grupo.filter((episodio) => tienePico(episodio, tipoPico)).length;
  const probabilidades: number[] = [];
  const candidatas: Array<{ probabilidad: number; hallazgo: FoodFinding }> = [];
  for (const { alimentos, juntos } of parejas.values()) {
    const comidasJuntos = new Set(juntos);
    const resto = valorables.filter((episodio) => !comidasJuntos.has(episodio));
    const porSeparado = alimentos.map((alimento) => resto.filter((episodio) => llevaAlimento(episodio, alimento.key)));
    const diasDistintos = new Set(juntos.map((episodio) => episodio.date)).size;
    if (juntos.length < MIN_APPEARANCES || diasDistintos < MIN_DAYS || resto.length < MIN_OTHERS || porSeparado.some((grupo) => grupo.length < VECES_MINIMAS_POR_SEPARADO)) continue;
    const picos = contarPicos(juntos);
    const probabilidad = probabilidadPorAzar(picos, juntos.length, contarPicos(resto), resto.length);
    probabilidades.push(probabilidad);
    const rate = picos / juntos.length;
    const peorPorSeparado = Math.max(...porSeparado.map((grupo) => contarPicos(grupo) / grupo.length));
    if (picos < MIN_EVENTS || rate < MIN_RATE || rate - peorPorSeparado < DIFERENCIA_MINIMA_DE_LA_PAREJA) continue;
    const name = listaDeNombres(alimentos.map((alimento) => alimento.label));
    const intervalos = intervalosDePicos(juntos, tipoPico);
    const detallePorSeparado = alimentos.map((alimento, posicion) => `«${alimento.label}» sin el otro, en ${contarPicos(porSeparado[posicion])} de ${porSeparado[posicion].length}`).join('; ');
    candidatas.push({
      probabilidad,
      hallazgo: {
        outcome: tipoPico,
        scope: 'combinacion',
        name,
        clavesAlimentos: alimentos.map((alimento) => alimento.key),
        intervalos,
        n: juntos.length,
        days: diasDistintos,
        events: picos,
        rate,
        others: contarPicos(resto) / resto.length,
        text:
          `La combinación de ${name} acaba peor que cada uno por separado: juntos, la glucemia ${describirPico(tipoPico)} en ${picos} de ${juntos.length} comidas (${detallePorSeparado}). ` +
          `${tipoPico === 'hiper' ? 'Los picos' : 'Las bajadas'} se registraron ${describirIntervalos(intervalos)}. Puede influir también la cantidad total o la dosis: conviene revisarlo con el equipo médico.`,
      },
    });
  }
  const corte = corteDeAzar(probabilidades);
  return candidatas
    .filter((candidata) => candidata.probabilidad <= corte)
    .sort((primera, segunda) => primera.probabilidad - segunda.probabilidad)
    .map((candidata) => candidata.hallazgo);
}

/** Avisos para la previsión de una comida: lo que ya se ha repetido con los alimentos, o las combinaciones, que lleva. */
export function avisosParaLaPrevision(comida: Meal, patrones: FoodPatterns, foods: Food[]): Array<{ tipoPico: Outcome; sinHidratos: boolean; texto: string }> {
  const clavesDeLaComida = new Set((comida.items ?? []).filter((alimento) => alimento.name?.trim()).map((alimento) => norm(findFood(alimento.name, foods)?.name ?? alimento.name)));
  const queLeAfectan = patrones.findings.filter((hallazgo) => hallazgo.clavesAlimentos.length > 0 && hallazgo.clavesAlimentos.every((clave) => clavesDeLaComida.has(clave)));
  const combinaciones = queLeAfectan.filter((hallazgo) => hallazgo.scope === 'combinacion');
  return queLeAfectan
    // si la combinación ya sale, no se repite cada alimento suelto
    .filter((hallazgo) => hallazgo.scope !== 'alimento' || !combinaciones.some((combinacion) => combinacion.outcome === hallazgo.outcome && combinacion.clavesAlimentos.includes(hallazgo.clavesAlimentos[0])))
    .slice(0, MAXIMO_AVISOS_POR_PREVISION)
    .map((hallazgo) => {
      // solo sirven las horas de esta misma comida: las de otra no dicen cuándo medir en esta
      const intervalos = hallazgo.intervalos.filter((intervalo) => intervalo.comida === comida.name);
      const casos = `en ${hallazgo.events} de ${hallazgo.n} comidas`;
      const nombre = hallazgo.scope === 'combinacion' ? `la combinación de ${hallazgo.name}` : `«${hallazgo.name}»`;
      const texto =
        hallazgo.scope === 'sinHidratos'
          ? `${redactarAvisoSinHidratos(hallazgo.name, true, hallazgo.outcome, intervalos)} Hasta ahora ha pasado ${casos}.`
          : `Con ${nombre}, la glucemia ${describirPico(hallazgo.outcome)} ${casos} anteriores. La curva prevista no lo tiene en cuenta: conviene medir ${describirIntervalos(intervalos)}.`;
      return { tipoPico: hallazgo.outcome, sinHidratos: hallazgo.scope === 'sinHidratos', texto };
    });
}

export function foodPatterns(days: DayRecord[], foods: Food[]): FoodPatterns {
  const { episodes, usedSensor } = buildEpisodes(days, foods);
  const episodiosValorados = episodes.filter((episodio) => episodio.evaluable);
  const food = [...analyze(episodes, 'hipo', 'alimento'), ...analyze(episodes, 'hiper', 'alimento')];
  // de los grupos, como mucho dos (los alimentos concretos son más útiles)
  const groups = [...analyze(episodes, 'hipo', 'grupo'), ...analyze(episodes, 'hiper', 'grupo')]
    // si un único alimento ya explica el grupo (mismas comidas y picos), no se repite
    .filter((hallazgoGrupo) => !food.some((hallazgoAlimento) => hallazgoAlimento.outcome === hallazgoGrupo.outcome && hallazgoAlimento.n === hallazgoGrupo.n && hallazgoAlimento.events === hallazgoGrupo.events))
    .slice(0, 2);
  const combinaciones = [...analizarCombinaciones(episodes, 'hipo'), ...analizarCombinaciones(episodes, 'hiper')].slice(0, MAXIMO_COMBINACIONES);
  const sinHidratos = [...analyze(episodes, 'hipo', 'sinHidratos'), ...analyze(episodes, 'hiper', 'sinHidratos')].slice(0, MAXIMO_AVISOS_SIN_HIDRATOS);
  const findings = [...combinaciones, ...food.slice(0, MAX_FINDINGS), ...groups, ...sinHidratos];
  return {
    findings,
    episodes: episodiosValorados.length,
    days: new Set(episodiosValorados.map((episodio) => episodio.date)).size,
    hyper: episodiosValorados.filter((episodio) => episodio.hyper).length,
    hypo: episodiosValorados.filter((episodio) => episodio.hypo).length,
    usedSensor,
  };
}
