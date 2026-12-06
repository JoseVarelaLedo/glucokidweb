/**
 * Lectura del CSV que exporta el monitor (FreeStyle Libre / LibreView, en español o inglés).
 *
 * Es cálculo puro, sin Angular. Solo se leen las columnas de glucosa, la marca de tiempo y el tipo de registro: la primera línea del
 * archivo («Generado por …») lleva el nombre del niño y se descarta sin leerla, así que nunca se guarda ni se muestra.
 */

export const MAX_CSV_BYTES = 8 * 1024 * 1024;
export const MAX_CSV_ROWS = 60000;
/** Rango de glucosa aceptado (el sensor mide 40–400; se admite algo de margen). */
export const GLU_MIN = 20;
export const GLU_MAX = 600;

/** Un punto con la hora del reloj del dispositivo. `t` son minutos desde 1970 contando la hora local como si fuera UTC (solo sirve para restar). */
export interface LibrePoint {
  date: string; // AAAA-MM-DD
  min: number; // minutos desde las 00:00
  t: number;
  value: number;
}

export interface LibreParse {
  /** Historial automático (cada 5–15 min). */
  history: LibrePoint[];
  /** Escaneos manuales del sensor. */
  scans: LibrePoint[];
  /** Glucemias capilares (tira reactiva) que se anotaron en el lector o la app. */
  strips: LibrePoint[];
  /** Fechas con un «evento» del sensor (tipo 6; normalmente arranque o cambio de sensor). */
  eventDates: string[];
  rows: number;
  /** Filas con datos de glucosa que no se pudieron entender (fecha o valor ilegibles, o fuera de rango). */
  ignored: number;
  first: string;
  last: string;
  unit: 'mg/dL' | 'mmol/L';
}

export class LibreCsvError extends Error {}

/** Decodifica el archivo: UTF-8 y, si no lo es, Windows-1252 (el que usa LibreView en español). */
export function decodeCsv(contenido: ArrayBuffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(contenido);
  } catch {
    text = new TextDecoder('windows-1252').decode(contenido);
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Lector CSV con comillas (RFC 4180). */
function parseRows(text: string, delim: string): string[][] {
  const rows: string[][] = [];
  let fila: string[] = [];
  let cell = '';
  let dentroDeComillas = false;
  for (let indice = 0; indice < text.length; indice++) {
    const caracter = text[indice];
    if (dentroDeComillas) {
      if (caracter === '"') {
        if (text[indice + 1] === '"') {
          cell += '"';
          indice++;
        } else dentroDeComillas = false;
      } else cell += caracter;
    } else if (caracter === '"') dentroDeComillas = true;
    else if (caracter === delim) {
      fila.push(cell);
      cell = '';
    } else if (caracter === '\n' || caracter === '\r') {
      if (caracter === '\r' && text[indice + 1] === '\n') indice++;
      fila.push(cell);
      cell = '';
      rows.push(fila);
      fila = [];
      if (rows.length > MAX_CSV_ROWS + 10) throw new LibreCsvError('El archivo tiene demasiadas filas.');
    } else cell += caracter;
  }
  if (cell !== '' || fila.length) {
    fila.push(cell);
    rows.push(fila);
  }
  return rows;
}

const normalizarTexto = (texto: string): string =>
  texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** Nombres de columna conocidos (sin tildes ni mayúsculas) en español e inglés. */
const COLUMNAS_CONOCIDAS = {
  ts: ['sello de tiempo del dispositivo', 'device timestamp', 'marca de tiempo del dispositivo'],
  type: ['tipo de registro', 'record type'],
  hist: ['historial de glucosa mg/dl', 'historic glucose mg/dl', 'historial de glucosa mmol/l', 'historic glucose mmol/l'],
  scan: ['escaneo de glucosa mg/dl', 'scan glucose mg/dl', 'escaneo de glucosa mmol/l', 'scan glucose mmol/l'],
  strip: ['tira reactiva para glucosa mg/dl', 'strip glucose mg/dl', 'tira reactiva para glucosa mmol/l', 'strip glucose mmol/l'],
};

function findCol(header: string[], names: string[]): number {
  const cabeceraNormalizada = header.map(normalizarTexto);
  for (const nombre of names) {
    const indice = cabeceraNormalizada.indexOf(nombre);
    if (indice >= 0) return indice;
  }
  return -1;
}

const rellenarDosDigitos = (numero: number): string => String(numero).padStart(2, '0');

interface Stamp {
  y: number;
  a: number; // primer número (día o mes)
  b: number; // segundo número
  iso: boolean;
  h: number;
  mi: number;
}

function parseStamp(texto: string): Stamp | null {
  const textoLimpio = texto.trim();
  let coincidencia = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/.exec(textoLimpio);
  if (coincidencia) return { y: +coincidencia[1], a: +coincidencia[2], b: +coincidencia[3], iso: true, h: +coincidencia[4], mi: +coincidencia[5] };
  coincidencia = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})[ T](\d{1,2}):(\d{2})(?::\d{2})?\s*([AaPp]\.?[Mm]\.?)?$/.exec(textoLimpio);
  if (!coincidencia) return null;
  let hora = +coincidencia[4];
  if (coincidencia[6]) {
    const esPm = /^p/i.test(coincidencia[6]);
    if (hora < 1 || hora > 12) return null;
    hora = (hora % 12) + (esPm ? 12 : 0);
  }
  return { y: +coincidencia[3], a: +coincidencia[1], b: +coincidencia[2], iso: false, h: hora, mi: +coincidencia[5] };
}

function toPoint(marca: Stamp, dayFirst: boolean, value: number): LibrePoint | null {
  const day = marca.iso ? marca.b : dayFirst ? marca.a : marca.b;
  const mes = marca.iso ? marca.a : dayFirst ? marca.b : marca.a;
  if (mes < 1 || mes > 12 || day < 1 || day > 31 || marca.h > 23 || marca.mi > 59) return null;
  const milisegundos = Date.UTC(marca.y, mes - 1, day, marca.h, marca.mi);
  const fechaUtc = new Date(milisegundos);
  // fechas imposibles (31 de febrero…) se desplazan: las descartamos
  if (fechaUtc.getUTCMonth() !== mes - 1 || fechaUtc.getUTCDate() !== day) return null;
  return { date: `${marca.y}-${rellenarDosDigitos(mes)}-${rellenarDosDigitos(day)}`, min: marca.h * 60 + marca.mi, t: Math.round(milisegundos / 60000), value };
}

function leerNumero(texto: string | undefined, mmol: boolean): number | null {
  if (texto === undefined) return null;
  const textoLimpio = texto.trim().replace(',', '.');
  if (textoLimpio === '' || !/^-?\d+(\.\d+)?$/.test(textoLimpio)) return null;
  const valor = parseFloat(textoLimpio);
  return mmol ? Math.round(valor * 18.016) : Math.round(valor);
}

export function parseLibreCsv(text: string): LibreParse {
  // Se busca la fila de cabecera entre las primeras (la primera línea es un título con el nombre del niño y no se usa).
  const lines = text.split(/\r\n|\n|\r/, 8);
  let delim = ',';
  let headerAt = -1;
  for (let indice = 0; indice < Math.min(lines.length, 6); indice++) {
    const lineaNormalizada = normalizarTexto(lines[indice]);
    if (COLUMNAS_CONOCIDAS.ts.some((nombreColumna) => lineaNormalizada.includes(nombreColumna))) {
      headerAt = indice;
      delim = (lines[indice].match(/;/g)?.length ?? 0) > (lines[indice].match(/,/g)?.length ?? 0) ? ';' : (lines[indice].match(/\t/g)?.length ?? 0) > 5 ? '\t' : ',';
      break;
    }
  }
  if (headerAt < 0) throw new LibreCsvError('No parece un archivo exportado del monitor: no se encuentra la columna con la fecha y hora.');

  // Quitamos las líneas anteriores a la cabecera sin analizarlas.
  let offset = 0;
  for (let indiceLinea = 0; indiceLinea < headerAt; indiceLinea++) {
    const salto = /\r\n|\n|\r/.exec(text.slice(offset));
    offset += salto ? salto.index + salto[0].length : text.length;
  }
  const rows = parseRows(text.slice(offset), delim);
  const header = rows[0] ?? [];
  const indiceFechaHora = findCol(header, COLUMNAS_CONOCIDAS.ts);
  const indiceTipo = findCol(header, COLUMNAS_CONOCIDAS.type);
  const indiceHistorial = findCol(header, COLUMNAS_CONOCIDAS.hist);
  const indiceEscaneo = findCol(header, COLUMNAS_CONOCIDAS.scan);
  const indiceTira = findCol(header, COLUMNAS_CONOCIDAS.strip);
  if (indiceFechaHora < 0 || indiceTipo < 0 || (indiceHistorial < 0 && indiceEscaneo < 0 && indiceTira < 0)) {
    throw new LibreCsvError('Faltan columnas de glucosa o el tipo de registro. ¿Es la exportación de datos de glucosa?');
  }
  const mmol = [indiceHistorial, indiceEscaneo, indiceTira].some((indiceColumna) => indiceColumna >= 0 && /mmol/.test(normalizarTexto(header[indiceColumna])));

  const body = rows.slice(1).filter((fila) => fila.some((celda) => celda.trim() !== ''));
  // ¿día/mes o mes/día? Si algún primer número pasa de 12 es día primero; si lo pasa el segundo, mes primero.
  let dayFirst = true;
  for (const fila of body) {
    const marca = parseStamp(fila[indiceFechaHora] ?? '');
    if (!marca || marca.iso) continue;
    if (marca.a > 12) {
      dayFirst = true;
      break;
    }
    if (marca.b > 12) {
      dayFirst = false;
      break;
    }
  }

  const out: LibreParse = {
    history: [],
    scans: [],
    strips: [],
    eventDates: [],
    rows: body.length,
    ignored: 0,
    first: '',
    last: '',
    unit: mmol ? 'mmol/L' : 'mg/dL',
  };
  const events = new Set<string>();
  const seen = new Set<string>();
  for (const fila of body) {
    const type = (fila[indiceTipo] ?? '').trim();
    const cols: Array<[number, LibrePoint[]]> = [
      [indiceHistorial, out.history],
      [indiceEscaneo, out.scans],
      [indiceTira, out.strips],
    ];
    // tipo 0 = historial, 1 = escaneo, 2 = tira; pero se manda por la columna con valor (más robusto ante cambios de numeración)
    let hayValor = false;
    for (const [posicionColumna, list] of cols) {
      if (posicionColumna < 0) continue;
      const raw = (fila[posicionColumna] ?? '').trim();
      if (raw === '') continue;
      hayValor = true;
      const valor = leerNumero(raw, mmol);
      const marca = parseStamp(fila[indiceFechaHora] ?? '');
      const punto = valor !== null && valor >= GLU_MIN && valor <= GLU_MAX && marca ? toPoint(marca, dayFirst, valor) : null;
      if (!punto) {
        out.ignored++;
        continue;
      }
      const key = `${posicionColumna}|${punto.t}|${punto.value}`;
      if (seen.has(key)) continue; // el mismo dato puede venir repetido (lector y app)
      seen.add(key);
      list.push(punto);
    }
    if (!hayValor && type === '6') {
      const marca = parseStamp(fila[indiceFechaHora] ?? '');
      const punto = marca ? toPoint(marca, dayFirst, 0) : null;
      if (punto) events.add(punto.date);
    }
  }
  for (const serie of [out.history, out.scans, out.strips]) serie.sort((primero, segundo) => primero.t - segundo.t);
  const all = [...out.history, ...out.scans, ...out.strips];
  if (!all.length) throw new LibreCsvError(out.ignored ? 'No se ha podido leer ninguna glucosa del archivo (fechas o valores ilegibles).' : 'El archivo no contiene lecturas de glucosa.');
  out.first = all.reduce((acumulado, punto) => (punto.date < acumulado ? punto.date : acumulado), all[0].date);
  out.last = all.reduce((acumulado, punto) => (punto.date > acumulado ? punto.date : acumulado), all[0].date);
  out.eventDates = [...events].sort();
  return out;
}
