import { DayRecord } from './models';
import { addDays, fechaATexto, rellenarConCero, textoAFecha } from './util';

/** Cálculo de la evolución por semanas, meses y año a partir de los registros de los días. Solo informativo. */

export type Period = 'semana' | 'mes' | 'anio';

export const UMBRAL_HIPO = 70;
export const UMBRAL_HIPER = 180;
/** Mínimo de mediciones para comparar dos periodos con sentido. */
export const MIN_READINGS = 8;

export interface DateRange {
  from: string;
  to: string;
}

const MONTHS = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const MONTHS_SHORT = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const WEEKDAYS = ['L', 'M', 'X', 'J', 'V', 'S', 'D'];

/** Semana de lunes a domingo, mes o año natural que contiene la fecha. */
export function rangeOf(period: Period, anchor: string): DateRange {
  const fecha = textoAFecha(anchor);
  if (period === 'semana') {
    const offset = (fecha.getDay() + 6) % 7; // lunes = 0
    const from = addDays(anchor, -offset);
    return { from, to: addDays(from, 6) };
  }
  if (period === 'mes') {
    const last = new Date(fecha.getFullYear(), fecha.getMonth() + 1, 0).getDate();
    const anioMes = `${fecha.getFullYear()}-${rellenarConCero(fecha.getMonth() + 1)}`;
    return { from: `${anioMes}-01`, to: `${anioMes}-${rellenarConCero(last)}` };
  }
  return { from: `${fecha.getFullYear()}-01-01`, to: `${fecha.getFullYear()}-12-31` };
}

/** Desplaza la fecha de referencia n periodos (negativo = hacia atrás). */
export function shiftAnchor(period: Period, anchor: string, cantidadPeriodos: number): string {
  if (period === 'semana') return addDays(anchor, 7 * cantidadPeriodos);
  const fecha = textoAFecha(anchor);
  if (period === 'mes') return fechaATexto(new Date(fecha.getFullYear(), fecha.getMonth() + cantidadPeriodos, 1));
  return fechaATexto(new Date(fecha.getFullYear() + cantidadPeriodos, 0, 1));
}

export function periodLabel(period: Period, anchor: string): string {
  const rango = rangeOf(period, anchor);
  const inicio = textoAFecha(rango.from);
  const fin = textoAFecha(rango.to);
  if (period === 'anio') return String(inicio.getFullYear());
  if (period === 'mes') return `${MONTHS[inicio.getMonth()].replace(/^./, (letra) => letra.toUpperCase())} de ${inicio.getFullYear()}`;
  const sameMonth = inicio.getMonth() === fin.getMonth();
  return sameMonth
    ? `${inicio.getDate()}–${fin.getDate()} de ${MONTHS[fin.getMonth()]} de ${fin.getFullYear()}`
    : `${inicio.getDate()} ${MONTHS_SHORT[inicio.getMonth()]} – ${fin.getDate()} ${MONTHS_SHORT[fin.getMonth()]} ${fin.getFullYear()}`;
}

/* ------------------------------------------------------------------ */

/** Todas las glucemias con valor de un día (comidas, mediciones extra y actividad). */
export function dayReadings(dia: DayRecord): number[] {
  const out: number[] = [];
  const push = (valor: number | null | undefined) => {
    if (typeof valor === 'number' && Number.isFinite(valor) && valor > 0) out.push(valor);
  };
  for (const comida of dia.meals ?? []) {
    push(comida.before?.value);
    push(comida.after?.value);
  }
  for (const medicionExtra of dia.extras ?? []) push(medicionExtra.value);
  for (const actividad of dia.activities ?? []) {
    push(actividad.before?.value);
    push(actividad.after?.value);
  }
  return out;
}

function dayUnits(dia: DayRecord, kind: 'rapida' | 'lenta'): number | null {
  let total = 0;
  let any = false;
  for (const comida of dia.meals ?? []) {
    if (comida.kind === kind && typeof comida.before?.units === 'number') {
      total += comida.before.units;
      any = true;
    }
  }
  return any ? total : null;
}

function dayRations(dia: DayRecord): number | null {
  let total = 0;
  let any = false;
  for (const comida of dia.meals ?? []) {
    for (const alimento of comida.items ?? []) {
      if (typeof alimento.rations === 'number') {
        total += alimento.rations;
        any = true;
      }
    }
  }
  for (const medicionExtra of dia.extras ?? []) {
    if (typeof medicionExtra.extraRations === 'number' && medicionExtra.extraRations > 0) {
      total += medicionExtra.extraRations;
      any = true;
    }
  }
  return any ? total : null;
}

export interface Stats {
  n: number; // mediciones
  days: number; // días con alguna medición
  mean: number | null;
  sd: number | null;
  cv: number | null; // coeficiente de variación, %
  min: number | null;
  max: number | null;
  low: number; // nº de mediciones < 70
  high: number; // nº de mediciones > 180
  pctLow: number;
  pctIn: number;
  pctHigh: number;
  rapidPerDay: number | null;
  lentaPerDay: number | null;
  rationsPerDay: number | null;
}

const promedio = (valores: number[]): number | null => (valores.length ? valores.reduce((acumulado, elemento) => acumulado + elemento, 0) / valores.length : null);

export function computeStats(days: DayRecord[]): Stats {
  const all: number[] = [];
  let withData = 0;
  const rapid: number[] = [];
  const lenta: number[] = [];
  const rations: number[] = [];
  for (const dia of days) {
    const lecturas = dayReadings(dia);
    if (lecturas.length) {
      withData++;
      all.push(...lecturas);
    }
    const unidadesRapida = dayUnits(dia, 'rapida');
    if (unidadesRapida !== null) rapid.push(unidadesRapida);
    const unidadesLenta = dayUnits(dia, 'lenta');
    if (unidadesLenta !== null) lenta.push(unidadesLenta);
    const racionesDia = dayRations(dia);
    if (racionesDia !== null) rations.push(racionesDia);
  }
  const cantidadMediciones = all.length;
  const mean = promedio(all);
  let desviacion: number | null = null;
  if (mean !== null && cantidadMediciones > 1) desviacion = Math.sqrt(all.reduce((acumulado, valor) => acumulado + (valor - mean) ** 2, 0) / (cantidadMediciones - 1));
  const medicionesBajas = all.filter((valor) => valor < UMBRAL_HIPO).length;
  const medicionesAltas = all.filter((valor) => valor > UMBRAL_HIPER).length;
  const porcentaje = (cantidad: number) => (cantidadMediciones ? (cantidad / cantidadMediciones) * 100 : 0);
  return {
    n: cantidadMediciones,
    days: withData,
    mean,
    sd: desviacion,
    cv: mean && desviacion !== null ? (desviacion / mean) * 100 : null,
    min: cantidadMediciones ? Math.min(...all) : null,
    max: cantidadMediciones ? Math.max(...all) : null,
    low: medicionesBajas,
    high: medicionesAltas,
    pctLow: porcentaje(medicionesBajas),
    pctIn: porcentaje(cantidadMediciones - medicionesBajas - medicionesAltas),
    pctHigh: porcentaje(medicionesAltas),
    rapidPerDay: promedio(rapid),
    lentaPerDay: promedio(lenta),
    rationsPerDay: promedio(rations),
  };
}

/* ------------------------------------------------------------------ */

export interface Bucket extends Stats {
  key: string;
  label: string;
  /** Etiqueta larga para tablas y descripciones. */
  longLabel: string;
  from: string;
  to: string;
}

/** Semana y mes se dibujan por días; el año, por meses. */
export function buildBuckets(period: Period, range: DateRange, days: DayRecord[]): Bucket[] {
  const byDate = new Map(days.map((dia) => [dia.date, dia]));
  const out: Bucket[] = [];
  if (period === 'anio') {
    const year = textoAFecha(range.from).getFullYear();
    for (let indiceMes = 0; indiceMes < 12; indiceMes++) {
      const anioMes = `${year}-${rellenarConCero(indiceMes + 1)}`;
      const last = new Date(year, indiceMes + 1, 0).getDate();
      const list: DayRecord[] = [];
      for (let diaDelMes = 1; diaDelMes <= last; diaDelMes++) {
        const registro = byDate.get(`${anioMes}-${rellenarConCero(diaDelMes)}`);
        if (registro) list.push(registro);
      }
      out.push({ ...computeStats(list), key: anioMes, label: MONTHS_SHORT[indiceMes], longLabel: MONTHS[indiceMes], from: `${anioMes}-01`, to: `${anioMes}-${rellenarConCero(last)}` });
    }
    return out;
  }
  for (let date = range.from; date <= range.to; date = addDays(date, 1)) {
    const registro = byDate.get(date);
    const fechaObjeto = textoAFecha(date);
    const inicialDiaSemana = WEEKDAYS[(fechaObjeto.getDay() + 6) % 7];
    out.push({
      ...computeStats(registro ? [registro] : []),
      key: date,
      label: period === 'semana' ? `${inicialDiaSemana} ${fechaObjeto.getDate()}` : String(fechaObjeto.getDate()),
      longLabel: `${inicialDiaSemana} ${fechaObjeto.getDate()} ${MONTHS_SHORT[fechaObjeto.getMonth()]}`,
      from: date,
      to: date,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */

export type Verdict = 'mejor' | 'peor' | 'igual';

export interface Comparison {
  label: string;
  now: string;
  before: string;
  delta: string;
  verdict: Verdict | null;
}

export interface Trend {
  /** Titular: mejora, empeora o estable (o que no hay datos para comparar). */
  headline: string;
  tone: 'ok' | 'atencion' | 'info';
  /** Sentido del titular: mejora, empeora o estable (null si no se puede comparar). */
  dir: 'mejor' | 'peor' | 'igual' | null;
  notes: string[];
  comparisons: Comparison[];
  /** Evolución dentro del propio periodo (primera mitad frente a la segunda), si hay datos suficientes. */
  inside: string | null;
}

const formatoEntero = (numero: number): string => Math.round(numero).toLocaleString('es-ES');
const formatoUnDecimal = (numero: number): string => numero.toLocaleString('es-ES', { maximumFractionDigits: 1 });
const sign = (numero: number, formato: (valor: number) => string): string => (numero > 0 ? '+' : numero < 0 ? '−' : '') + formato(Math.abs(numero));

function crearComparacion(
  label: string,
  ahora: number | null,
  before: number | null,
  formato: (valor: number) => string,
  unit: string,
  better: 'up' | 'down' | null,
  tolerancia: number,
): Comparison {
  if (ahora === null || before === null) {
    return { label, now: ahora === null ? '—' : formato(ahora) + unit, before: before === null ? '—' : formato(before) + unit, delta: '—', verdict: null };
  }
  const diferencia = ahora - before;
  let verdict: Verdict | null = null;
  if (better) verdict = Math.abs(diferencia) < tolerancia ? 'igual' : (diferencia > 0) === (better === 'up') ? 'mejor' : 'peor';
  return { label, now: formato(ahora) + unit, before: formato(before) + unit, delta: sign(diferencia, formato) + unit, verdict };
}

/** Resume la tendencia respecto al periodo anterior y dentro del propio periodo. */
export function buildTrend(period: Period, current: DayRecord[], previous: DayRecord[]): Trend {
  const estadisticasActuales = computeStats(current);
  const estadisticasAnteriores = computeStats(previous);
  const elPeriodoAnterior = period === 'semana' ? 'la semana anterior' : period === 'mes' ? 'el mes anterior' : 'el año anterior';
  const alPeriodoAnterior = period === 'semana' ? 'a la semana anterior' : period === 'mes' ? 'al mes anterior' : 'al año anterior';

  const comparisons: Comparison[] = [
    crearComparacion('Mediciones en rango (70–180)', estadisticasActuales.n ? estadisticasActuales.pctIn : null, estadisticasAnteriores.n ? estadisticasAnteriores.pctIn : null, formatoEntero, ' %', 'up', 3),
    crearComparacion('Por debajo de 70', estadisticasActuales.n ? estadisticasActuales.pctLow : null, estadisticasAnteriores.n ? estadisticasAnteriores.pctLow : null, formatoUnDecimal, ' %', 'down', 1),
    crearComparacion('Por encima de 180', estadisticasActuales.n ? estadisticasActuales.pctHigh : null, estadisticasAnteriores.n ? estadisticasAnteriores.pctHigh : null, formatoEntero, ' %', 'down', 3),
    crearComparacion('Glucemia media', estadisticasActuales.mean, estadisticasAnteriores.mean, formatoEntero, ' mg/dL', null, 0),
    crearComparacion('Variabilidad (CV)', estadisticasActuales.cv, estadisticasAnteriores.cv, formatoEntero, ' %', 'down', 3),
    crearComparacion('Insulina rápida por día', estadisticasActuales.rapidPerDay, estadisticasAnteriores.rapidPerDay, formatoUnDecimal, ' U', null, 0),
  ];

  let headline: string;
  let tone: Trend['tone'] = 'info';
  let direccion: Trend['dir'] = null;
  const notes: string[] = [];

  if (estadisticasActuales.n < MIN_READINGS) {
    headline = 'Aún hay pocas mediciones en este periodo para sacar conclusiones.';
  } else if (estadisticasAnteriores.n < MIN_READINGS) {
    headline = `No hay suficientes mediciones en ${elPeriodoAnterior} para comparar.`;
  } else {
    const diferenciaEnRango = estadisticasActuales.pctIn - estadisticasAnteriores.pctIn;
    if (diferenciaEnRango >= 5) {
      headline = `Mejora: ${formatoEntero(estadisticasActuales.pctIn)} % de las mediciones en rango, ${formatoEntero(diferenciaEnRango)} puntos más que ${elPeriodoAnterior}.`;
      tone = 'ok';
      direccion = 'mejor';
    } else if (diferenciaEnRango <= -5) {
      headline = `Empeora: ${formatoEntero(estadisticasActuales.pctIn)} % de las mediciones en rango, ${formatoEntero(-diferenciaEnRango)} puntos menos que ${elPeriodoAnterior}.`;
      tone = 'atencion';
      direccion = 'peor';
    } else {
      direccion = 'igual';
      headline = `Estable: ${formatoEntero(estadisticasActuales.pctIn)} % de las mediciones en rango, parecido ${alPeriodoAnterior}.`;
    }
    const diferenciaBajas = estadisticasActuales.low - estadisticasAnteriores.low;
    if (estadisticasActuales.low > 0) {
      notes.push(
        `${estadisticasActuales.low} ${estadisticasActuales.low === 1 ? 'medición' : 'mediciones'} por debajo de 70 mg/dL` +
          (estadisticasAnteriores.low ? ` (${estadisticasAnteriores.low} en ${elPeriodoAnterior})` : '') +
          '. Conviene revisar cuándo ocurren.',
      );
      if (diferenciaBajas > 0 && period !== 'anio') tone = 'atencion';
    } else {
      notes.push('Ninguna medición por debajo de 70 mg/dL.');
    }
    if (estadisticasActuales.mean !== null && estadisticasAnteriores.mean !== null && Math.abs(estadisticasActuales.mean - estadisticasAnteriores.mean) >= 10) {
      notes.push(`La glucemia media ${estadisticasActuales.mean > estadisticasAnteriores.mean ? 'sube' : 'baja'} ${formatoEntero(Math.abs(estadisticasActuales.mean - estadisticasAnteriores.mean))} mg/dL respecto ${alPeriodoAnterior}.`);
    }
    if (estadisticasActuales.cv !== null && estadisticasActuales.cv > 36) notes.push(`Variabilidad alta (CV ${formatoEntero(estadisticasActuales.cv)} %): las glucemias oscilan mucho. La referencia habitual es por debajo del 36 %.`);
  }

  // Dentro del periodo: primera mitad frente a segunda mitad de las mediciones
  let inside: string | null = null;
  const dayList = [...current].sort((primero, segundo) => primero.date.localeCompare(segundo.date)).filter((dia) => dayReadings(dia).length);
  if (dayList.length >= 4) {
    const half = Math.floor(dayList.length / 2);
    const primeraMitad = computeStats(dayList.slice(0, half));
    const segundaMitad = computeStats(dayList.slice(dayList.length - half));
    if (primeraMitad.n >= 6 && segundaMitad.n >= 6 && primeraMitad.mean !== null && segundaMitad.mean !== null) {
      const diferenciaMedia = segundaMitad.mean - primeraMitad.mean;
      const diferenciaEnRangoInterna = segundaMitad.pctIn - primeraMitad.pctIn;
      if (Math.abs(diferenciaEnRangoInterna) >= 8) inside = `Dentro del periodo, las mediciones en rango pasan del ${formatoEntero(primeraMitad.pctIn)} % al ${formatoEntero(segundaMitad.pctIn)} % (${diferenciaEnRangoInterna > 0 ? 'mejora' : 'empeora'}).`;
      else if (Math.abs(diferenciaMedia) >= 10) inside = `Dentro del periodo, la glucemia media ${diferenciaMedia > 0 ? 'sube' : 'baja'} de ${formatoEntero(primeraMitad.mean)} a ${formatoEntero(segundaMitad.mean)} mg/dL.`;
      else inside = 'Dentro del periodo no se aprecia una tendencia clara.';
    }
  }

  return { headline, tone, dir: direccion, notes, comparisons, inside };
}
