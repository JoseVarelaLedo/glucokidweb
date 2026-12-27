/**
 * Lectura y validación de anotaciones. Las filas llegan del Excel mensual (una pestaña por día, ver `records-xlsx.ts`) o de un CSV con una fila por anotación: insulina, comidas con sus raciones, fin de comida,
 * mediciones intermedias (capilar o sensor) y actividad física.
 *
 * Columnas (el orden da igual; las que sobren se ignoran): Fecha, Momento, Tipo, Hora, Hora fin, Glucemia, Flecha, Unidades, Origen,
 * Alimento o actividad, Raciones, Nota. Opcional, solo para actividades: Glucemia al acabar.
 *
 * Tipos de fila: «Insulina» (hora, glucemia, flecha y unidades al administrar), «Alimento» (alimento y raciones; la hora es la de empezar a comer),
 * «Fin de comida» (hora, glucemia, flecha), «Intermedia» (medición entre dos administraciones: origen Capilar o Sensor, nota, raciones extra) y
 * «Actividad» (tipo de actividad, hora de inicio y de fin, glucemia y flecha al empezar, glucemia al acabar, raciones extra y nota como incidencia).
 * «Empieza a comer» (solo la hora) equivale a poner la hora en la primera fila de alimento.
 *
 * Es un módulo puro (sin Angular ni Firestore): lee y valida; no guarda nada. Un día con algún error no se importa entero, para no dejar días a medias.
 */
import { PRE_ID } from './defaults';
import { Arrow, DayRecord, Food, InjectionDef, MeasureSource } from './models';
import { findFood, isCarbFree } from './predict';
import { formatearNumero, uid } from './util';

export const MAX_FILAS_IMPORTACION = 5000;
export const MAX_DIAS_IMPORTACION = 366;
export const GLUCEMIA_MIN = 20;
export const GLUCEMIA_MAX = 600;
export const RACIONES_MAX = 30;

export type TipoFila = 'insulina' | 'alimento' | 'inicio' | 'fin' | 'intermedia' | 'actividad';

export interface LecturaImportada {
  time: string;
  value: number | null;
  arrow: Arrow | null;
}
export interface ComidaImportada {
  injectionId: string;
  before?: LecturaImportada & { units: number | null };
  foodTime?: string;
  items: Array<{ name: string; rations: number | null; enCatalogo: boolean }>;
  after?: LecturaImportada;
}
export interface IntermediaImportada extends LecturaImportada {
  afterInjectionId: string; // id de la administración, o PRE_ID
  source: MeasureSource;
  note: string;
  extraRations: number | null;
}
export interface ActividadImportada {
  start: string;
  end: string;
  type: string;
  incident: string;
  before: LecturaImportada;
  after: LecturaImportada;
  extraRations: number | null;
}
export interface DiaImportado {
  date: string;
  comidas: Record<string, ComidaImportada>;
  intermedias: IntermediaImportada[];
  actividades: ActividadImportada[];
  filas: number;
}
export interface ProblemaFila {
  fila: number; // número de fila en el archivo (la cabecera es la 1, o donde esté)
  fecha?: string;
  /** Dónde está el problema dicho para una persona («Pestaña 5, Desayuno…»); si falta, se usa el número de fila. */
  lugar?: string;
  mensaje: string;
}
export interface ResultadoLectura {
  dias: DiaImportado[];
  /** Días con algún error: no se importan. */
  diasConError: string[];
  errores: ProblemaFila[];
  avisos: ProblemaFila[];
  filas: number;
  /** Alimentos que no están en el catálogo (se guardan tal como se escriben). */
  alimentosDesconocidos: string[];
}

export interface ContextoLectura {
  injections: readonly InjectionDef[];
  foods: readonly Food[];
  doseStep: number;
  hoy: string;
}

/* ------------------------------ utilidades de texto ------------------------------ */

export function normalizarClave(texto: string): string {
  return texto
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9→↑↓↗↘ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parte el CSV en filas de celdas (comillas, saltos de línea dentro de comillas, BOM). El separador se detecta en la primera línea con texto. */
export function partirCsv(texto: string): string[][] {
  const limpio = texto.replace(/^﻿/, '');
  const primera = limpio.split(/\r\n|\n|\r/).find((linea) => linea.trim() !== '') ?? '';
  const candidatos = [';', ',', '\t'];
  const separador = candidatos.map((c) => ({ c, n: primera.split(c).length })).sort((a, b) => b.n - a.n)[0].c;
  const filas: string[][] = [];
  let fila: string[] = [];
  let celda = '';
  let entreComillas = false;
  for (let i = 0; i < limpio.length; i++) {
    const caracter = limpio[i];
    if (entreComillas) {
      if (caracter === '"') {
        if (limpio[i + 1] === '"') {
          celda += '"';
          i++;
        } else entreComillas = false;
      } else celda += caracter;
    } else if (caracter === '"') entreComillas = true;
    else if (caracter === separador) {
      fila.push(celda);
      celda = '';
    } else if (caracter === '\n' || caracter === '\r') {
      if (caracter === '\r' && limpio[i + 1] === '\n') i++;
      fila.push(celda);
      filas.push(fila);
      fila = [];
      celda = '';
    } else celda += caracter;
  }
  if (celda !== '' || fila.length) {
    fila.push(celda);
    filas.push(fila);
  }
  return filas;
}

const rellenar = (n: number): string => String(n).padStart(2, '0');

/** Fecha en AAAA-MM-DD a partir de «05/11/2026», «5-11-26», «2026-11-05», «05.11.2026» o un número de serie de Excel. */
export function leerFecha(texto: string): string | null {
  const t = texto.trim();
  let a: number, m: number, d: number;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/.exec(t);
  if (r) [a, m, d] = [+r[1], +r[2], +r[3]];
  else if ((r = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/.exec(t))) [d, m, a] = [+r[1], +r[2], r[3].length === 2 ? 2000 + +r[3] : +r[3]];
  else if (/^\d{5}$/.test(t) && +t > 30000 && +t < 70000) {
    const f = new Date(Date.UTC(1899, 11, 30) + +t * 86400000);
    [a, m, d] = [f.getUTCFullYear(), f.getUTCMonth() + 1, f.getUTCDate()];
  } else return null;
  const fecha = new Date(Date.UTC(a, m - 1, d));
  if (fecha.getUTCFullYear() !== a || fecha.getUTCMonth() !== m - 1 || fecha.getUTCDate() !== d) return null;
  return `${a}-${rellenar(m)}-${rellenar(d)}`;
}

/** Hora en HH:mm a partir de «8:30», «08:30», «8:30:00», «8.30», «8:30 h» o la fracción de día de Excel (0,354…). */
export function leerHora(texto: string): string | null {
  const t = texto.trim().replace(/\s*h$/i, '');
  const r = /^(\d{1,2})[:.](\d{2})(?::\d{2})?$/.exec(t);
  if (r) {
    const h = +r[1];
    const mi = +r[2];
    return h < 24 && mi < 60 ? `${rellenar(h)}:${rellenar(mi)}` : null;
  }
  if (/^0?[.,]\d+$/.test(t)) {
    const minutos = Math.round(parseFloat(t.replace(',', '.')) * 1440) % 1440;
    return `${rellenar(Math.floor(minutos / 60))}:${rellenar(minutos % 60)}`;
  }
  return null;
}

export function leerNumero(texto: string): number | null {
  const t = texto.trim().replace(/\s/g, '');
  if (!/^-?\d+([.,]\d+)?$/.test(t)) return null;
  return parseFloat(t.replace(',', '.'));
}

const FLECHAS: Record<string, Arrow> = {
  '↑': 'up',
  'sube rapido': 'up',
  'sube muy rapido': 'up',
  arriba: 'up',
  '↗': 'upRight',
  sube: 'upRight',
  '→': 'flat',
  estable: 'flat',
  igual: 'flat',
  '↘': 'downRight',
  baja: 'downRight',
  '↓': 'down',
  'baja rapido': 'down',
  'baja muy rapido': 'down',
  abajo: 'down',
};

/** Antes de esta hora, una medición «después de» una comida posterior es en realidad de la madrugada del día siguiente. */
const FIN_MADRUGADA = '06:00';

const TIPOS: Record<string, TipoFila> = {
  insulina: 'insulina',
  'insulina antes de comer': 'insulina',
  administracion: 'insulina',
  alimento: 'alimento',
  comida: 'alimento',
  'empieza a comer': 'inicio',
  'fin de comida': 'fin',
  'fin comida': 'fin',
  'al terminar': 'fin',
  'al terminar de comer': 'fin',
  intermedia: 'intermedia',
  medicion: 'intermedia',
  'medicion intermedia': 'intermedia',
  actividad: 'actividad',
  ejercicio: 'actividad',
};

const COLUMNAS: Record<string, string> = {
  fecha: 'fecha',
  momento: 'momento',
  tipo: 'tipo',
  hora: 'hora',
  'hora fin': 'horaFin',
  glucemia: 'glucemia',
  'glucemia al acabar': 'glucemiaFin',
  flecha: 'flecha',
  unidades: 'unidades',
  origen: 'origen',
  'alimento o actividad': 'alimento',
  alimento: 'alimento',
  actividad: 'alimento',
  raciones: 'raciones',
  nota: 'nota',
  notas: 'nota',
  incidencia: 'nota',
};

/* ------------------------------ lectura ------------------------------ */

export function resultadoVacio(): ResultadoLectura {
  return { dias: [], diasConError: [], errores: [], avisos: [], filas: 0, alimentosDesconocidos: [] };
}

export function leerAnotaciones(texto: string, contexto: ContextoLectura): ResultadoLectura {
  return leerFilas(partirCsv(texto), contexto);
}

/** Valida las filas (con su cabecera). `lugares[i]` describe de dónde sale la fila i, para que los errores se entiendan. */
export function leerFilas(filasCrudas: string[][], contexto: ContextoLectura, lugares?: readonly string[]): ResultadoLectura {
  const resultado = resultadoVacio();

  // cabecera: la primera fila que tenga «fecha» y «tipo»
  let indiceCabecera = -1;
  let columnas: Record<string, number> = {};
  for (let i = 0; i < Math.min(filasCrudas.length, 30); i++) {
    const mapa: Record<string, number> = {};
    filasCrudas[i].forEach((c, j) => {
      const clave = COLUMNAS[normalizarClave(c)];
      if (clave && !(clave in mapa)) mapa[clave] = j;
    });
    if ('fecha' in mapa && 'tipo' in mapa && 'momento' in mapa) {
      indiceCabecera = i;
      columnas = mapa;
      break;
    }
  }
  if (indiceCabecera < 0) {
    resultado.errores.push({ fila: 1, mensaje: 'No se encuentra la cabecera. El archivo debe tener, como mínimo, las columnas «Fecha», «Momento» y «Tipo» (usa la plantilla).' });
    return resultado;
  }

  const momentos = new Map<string, InjectionDef>();
  for (const pauta of contexto.injections) {
    momentos.set(normalizarClave(pauta.name), pauta);
    momentos.set(normalizarClave(pauta.id), pauta);
  }
  const PREVIAS = new Set(['antes del desayuno', 'madrugada', 'previa', 'previa al desayuno', 'antes desayuno', 'pre']);

  const celda = (fila: string[], clave: string): string => (clave in columnas ? (fila[columnas[clave]] ?? '').trim() : '');
  const dias = new Map<string, DiaImportado>();
  const erroresPorDia = new Set<string>();
  const desconocidos = new Set<string>();
  const vistas = new Set<string>(); // día|momento|tipo únicos (insulina y fin de comida)

  for (let i = indiceCabecera + 1; i < filasCrudas.length; i++) {
    const fila = filasCrudas[i];
    if (fila.every((c) => c.trim() === '')) continue;
    const numeroFila = i + 1;
    const lugar = lugares?.[i];
    resultado.filas++;
    if (resultado.filas > MAX_FILAS_IMPORTACION) {
      resultado.errores.push({ fila: numeroFila, mensaje: `Demasiadas filas (máximo ${MAX_FILAS_IMPORTACION}). Divide el archivo en partes.` });
      break;
    }
    const textoFecha = celda(fila, 'fecha');
    const fecha = leerFecha(textoFecha);
    const falla = (mensaje: string): void => {
      resultado.errores.push({ fila: numeroFila, fecha: fecha ?? undefined, lugar, mensaje });
      if (fecha) erroresPorDia.add(fecha);
    };
    const avisa = (mensaje: string): void => {
      resultado.avisos.push({ fila: numeroFila, fecha: fecha ?? undefined, lugar, mensaje });
    };
    if (!fecha) {
      falla(textoFecha ? `Fecha no válida: «${textoFecha}». Usa el formato 05/11/2026.` : 'Falta la fecha.');
      continue;
    }
    if (fecha > contexto.hoy) {
      falla('La fecha es futura.');
      continue;
    }
    const tipo = TIPOS[normalizarClave(celda(fila, 'tipo'))];
    if (!tipo) {
      falla(`Tipo no reconocido: «${celda(fila, 'tipo')}». Usa Insulina, Alimento, Fin de comida, Intermedia o Actividad.`);
      continue;
    }

    let dia = dias.get(fecha);
    if (!dia) {
      dia = { date: fecha, comidas: {}, intermedias: [], actividades: [], filas: 0 };
      dias.set(fecha, dia);
    }
    dia.filas++;

    /* ---- campos comunes ---- */
    const textoHora = celda(fila, 'hora');
    const hora = textoHora ? leerHora(textoHora) : '';
    if (hora === null) {
      falla(`Hora no válida: «${textoHora}». Usa el formato 08:30.`);
      continue;
    }
    let glucemia: number | null = null;
    const textoGlucemia = celda(fila, 'glucemia');
    if (textoGlucemia) {
      glucemia = leerNumero(textoGlucemia);
      if (glucemia === null || glucemia < GLUCEMIA_MIN || glucemia > GLUCEMIA_MAX) {
        falla(`Glucemia no válida: «${textoGlucemia}» (debe estar entre ${GLUCEMIA_MIN} y ${GLUCEMIA_MAX} mg/dL; si está en mmol/L, conviértela antes).`);
        continue;
      }
      glucemia = Math.round(glucemia);
    }
    let flecha: Arrow | null = null;
    const textoFlecha = celda(fila, 'flecha');
    if (textoFlecha) {
      flecha = FLECHAS[normalizarClave(textoFlecha)] ?? null;
      if (!flecha) {
        falla(`Flecha no reconocida: «${textoFlecha}». Usa Sube rápido, Sube, Estable, Baja o Baja rápido.`);
        continue;
      }
    }
    const nota = celda(fila, 'nota');

    /* ---- actividad: no lleva momento ---- */
    if (tipo === 'actividad') {
      const nombre = celda(fila, 'alimento');
      const textoFin = celda(fila, 'horaFin');
      const fin = textoFin ? leerHora(textoFin) : '';
      if (fin === null) {
        falla(`Hora de fin no válida: «${textoFin}».`);
        continue;
      }
      if (!nombre) {
        falla('Falta el tipo de actividad (columna «Alimento o actividad»).');
        continue;
      }
      if (!hora) {
        falla('Falta la hora de inicio de la actividad.');
        continue;
      }
      let glucemiaFin: number | null = null;
      const textoGlucemiaFin = celda(fila, 'glucemiaFin');
      if (textoGlucemiaFin) {
        glucemiaFin = leerNumero(textoGlucemiaFin);
        if (glucemiaFin === null || glucemiaFin < GLUCEMIA_MIN || glucemiaFin > GLUCEMIA_MAX) {
          falla(`Glucemia al acabar no válida: «${textoGlucemiaFin}» (debe estar entre ${GLUCEMIA_MIN} y ${GLUCEMIA_MAX} mg/dL).`);
          continue;
        }
        glucemiaFin = Math.round(glucemiaFin);
      }
      let extra: number | null = null;
      const textoRaciones = celda(fila, 'raciones');
      if (textoRaciones) {
        extra = leerNumero(textoRaciones);
        if (extra === null || extra < 0 || extra > RACIONES_MAX) {
          falla(`Raciones no válidas: «${textoRaciones}».`);
          continue;
        }
      }
      if (fin && fin <= hora) avisa('La hora de fin es anterior o igual a la de inicio: se supondrá 1 hora.');
      dia.actividades.push({ start: hora, end: fin && fin > hora ? fin : '', type: nombre, incident: nota, before: { time: '', value: glucemia, arrow: flecha }, after: { time: '', value: glucemiaFin, arrow: null }, extraRations: extra });
      continue;
    }

    /* ---- momento ---- */
    const textoMomento = celda(fila, 'momento');
    const claveMomento = normalizarClave(textoMomento);
    let pauta: InjectionDef | undefined;
    let esPrevia = false;
    if (PREVIAS.has(claveMomento)) esPrevia = true;
    else pauta = momentos.get(claveMomento);
    if (!esPrevia && !pauta) {
      falla(`Momento no reconocido: «${textoMomento}». Usa: ${contexto.injections.map((p) => p.name).join(', ')}${tipo === 'intermedia' ? ' o «Antes del desayuno»' : ''}.`);
      continue;
    }
    if (esPrevia && tipo !== 'intermedia') {
      falla('«Antes del desayuno» solo vale para mediciones intermedias.');
      continue;
    }

    if (tipo === 'intermedia') {
      const textoOrigen = normalizarClave(celda(fila, 'origen'));
      let origen: MeasureSource = 'capilar';
      if (textoOrigen === 'sensor' || textoOrigen === 'monitor') origen = 'monitor';
      else if (textoOrigen && textoOrigen !== 'capilar') {
        falla(`Origen no reconocido: «${celda(fila, 'origen')}». Usa Capilar o Sensor.`);
        continue;
      }
      if (!hora || glucemia === null) {
        falla('Una medición intermedia necesita hora y glucemia.');
        continue;
      }
      const horaPinchazo = pauta ? dia.comidas[pauta.id]?.before?.time : '';
      if (horaPinchazo && hora < horaPinchazo) {
        if (hora < FIN_MADRUGADA) {
          falla(`La medición de las ${hora} es anterior al pinchazo (${horaPinchazo}). Si es de después de medianoche, anótala en el día siguiente, en «Antes del desayuno».`);
          continue;
        }
        avisa(`La medición de las ${hora} es anterior al pinchazo (${horaPinchazo}) de «${(pauta as InjectionDef).name}».`);
      }
      let extra: number | null = null;
      const textoRaciones = celda(fila, 'raciones');
      if (textoRaciones) {
        extra = leerNumero(textoRaciones);
        if (extra === null || extra < 0 || extra > RACIONES_MAX) {
          falla(`Raciones no válidas: «${textoRaciones}».`);
          continue;
        }
      }
      dia.intermedias.push({ afterInjectionId: esPrevia ? PRE_ID : (pauta as InjectionDef).id, time: hora, value: glucemia, arrow: flecha, source: origen, note: nota, extraRations: extra });
      continue;
    }

    const definicion = pauta as InjectionDef;
    const comida = (dia.comidas[definicion.id] ??= { injectionId: definicion.id, items: [] });

    if (tipo === 'insulina') {
      const clave = `${fecha}|${definicion.id}|i`;
      if (vistas.has(clave)) {
        falla(`«${definicion.name}» tiene dos filas de Insulina el mismo día.`);
        continue;
      }
      vistas.add(clave);
      let unidades: number | null = null;
      const textoUnidades = celda(fila, 'unidades');
      if (textoUnidades) {
        unidades = leerNumero(textoUnidades);
        if (unidades === null || unidades < 0 || unidades > (definicion.maxUnits || 50)) {
          falla(`Unidades no válidas: «${textoUnidades}» (máximo ${definicion.maxUnits || 50} para ${definicion.name}).`);
          continue;
        }
        if (contexto.doseStep > 0 && Math.abs(unidades / contexto.doseStep - Math.round(unidades / contexto.doseStep)) > 1e-9) avisa(`Las unidades (${unidades}) no son múltiplo de ${contexto.doseStep}.`);
      }
      if (!hora || glucemia === null || unidades === null) avisa(`Insulina de «${definicion.name}» incompleta (hacen falta hora, glucemia y unidades).`);
      comida.before = { time: hora ?? '', value: glucemia, arrow: flecha, units: unidades };
    } else if (tipo === 'inicio') {
      if (hora) comida.foodTime = hora;
    } else if (tipo === 'fin') {
      const clave = `${fecha}|${definicion.id}|f`;
      if (vistas.has(clave)) {
        falla(`«${definicion.name}» tiene dos filas de Fin de comida el mismo día.`);
        continue;
      }
      vistas.add(clave);
      if (!hora || glucemia === null) avisa(`Fin de comida de «${definicion.name}» incompleto (hacen falta hora y glucemia).`);
      comida.after = { time: hora ?? '', value: glucemia, arrow: flecha };
    } else {
      // alimento
      const nombre = celda(fila, 'alimento');
      if (!nombre) {
        falla('Falta el alimento.');
        continue;
      }
      let raciones: number | null = null;
      const textoRaciones = celda(fila, 'raciones');
      if (textoRaciones) {
        raciones = leerNumero(textoRaciones);
        if (raciones === null || raciones < 0 || raciones > RACIONES_MAX) {
          falla(`Raciones no válidas: «${textoRaciones}».`);
          continue;
        }
        if (Math.abs(raciones * 4 - Math.round(raciones * 4)) > 1e-9) avisa(`Las raciones (${raciones}) no son múltiplo de un cuarto de ración.`);
      } else if (!isCarbFree(nombre, contexto.foods as Food[])) avisa(`«${nombre}» sin raciones.`);
      const catalogo = findFood(nombre, contexto.foods as Food[]);
      if (!catalogo) desconocidos.add(nombre);
      comida.items.push({ name: catalogo ? catalogo.name : nombre, rations: raciones, enCatalogo: !!catalogo });
      if (hora && !comida.foodTime) comida.foodTime = hora;
    }
  }

  const tamanio = [...dias.keys()].length;
  if (tamanio > MAX_DIAS_IMPORTACION) {
    resultado.errores.push({ fila: 0, mensaje: `El archivo abarca ${tamanio} días (máximo ${MAX_DIAS_IMPORTACION} por importación). Divídelo en partes.` });
    return resultado;
  }
  resultado.diasConError = [...erroresPorDia].sort();
  resultado.dias = [...dias.values()].filter((d) => !erroresPorDia.has(d.date)).sort((a, b) => a.date.localeCompare(b.date));
  resultado.alimentosDesconocidos = [...desconocidos].sort((a, b) => a.localeCompare(b, 'es'));
  return resultado;
}

/* ------------------------------ construcción del día ------------------------------ */

/**
 * Pasa lo leído al registro de un día. `base` es el día tal como lo da `DataService.getDay` (con sus administraciones de Ajustes y, si lo hay, la serie del sensor, que se conserva).
 * Todo lo demás del día se parte de cero: la decisión de si se puede sobrescribir un día con datos se toma antes, en la pantalla.
 */
export function construirDia(base: DayRecord, importado: DiaImportado): DayRecord {
  const dia: DayRecord = { ...base, extras: [], activities: [], meals: base.meals.map((comida) => ({ ...comida, before: { time: '', value: null, arrow: null, units: null }, foodTime: '', items: [], after: { time: '', value: null, arrow: null } })) };
  for (const comida of dia.meals) {
    const leida = importado.comidas[comida.injectionId];
    if (!leida) continue;
    if (leida.before) comida.before = { ...leida.before };
    if (leida.after) comida.after = { ...leida.after };
    if (leida.foodTime) comida.foodTime = leida.foodTime;
    comida.items = leida.items.map((alimento) => ({ id: uid(), name: alimento.name, quantity: '', rations: alimento.rations }));
  }
  dia.extras = importado.intermedias
    .map((medicion) => ({ id: uid(), afterInjectionId: medicion.afterInjectionId, source: medicion.source, time: medicion.time, value: medicion.value, arrow: medicion.arrow, note: medicion.note, extraRations: medicion.extraRations }))
    .sort((primera, segunda) => primera.time.localeCompare(segunda.time));
  dia.activities = importado.actividades.map((actividad) => ({
    id: uid(),
    start: actividad.start,
    end: actividad.end,
    type: actividad.type,
    before: { ...actividad.before },
    after: { ...actividad.after },
    supplemented: !!actividad.extraRations,
    supplementDetail: actividad.extraRations ? `${formatearNumero(actividad.extraRations)} ${actividad.extraRations === 1 ? 'ración' : 'raciones'}` : '',
    incident: actividad.incident,
  }));
  return dia;
}
