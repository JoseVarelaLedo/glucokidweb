/**
 * Excel mensual de anotaciones: una pestaña por día (1 a 31) con el esqueleto completo del día. El mes y el año se eligen una vez, en «Inicio».
 *
 *  - `personalizarPlantilla`: rellena `public/plantilla-glucokid.xlsx` con el catálogo de alimentos y las administraciones de Ajustes.
 *  - `leerExcelMensual`: pasa las casillas a filas y las valida con `leerFilas` (las mismas reglas que el CSV).
 *
 * Las posiciones de las casillas son fijas (la plantilla está protegida para que no se puedan mover). Si se cambia el diseño del Excel hay que
 * cambiar aquí las constantes y subir VERSION_PLANTILLA. No guarda nada.
 */
import { ContextoLectura, ResultadoLectura, leerFilas, resultadoVacio } from './records-csv';
import { Food, InjectionDef } from './models';
import { Zip, abrirZip, cerrarZip, leerTexto, ponerTexto } from './xlsx-zip';

const MARCA_PLANTILLA = 'glucokid-dias';
const VERSION_PLANTILLA = 1;
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

/** Fila del título de cada bloque de comida (rápida) y casillas de la hoja «Listas» donde va el id de su administración. */
const FILAS_COMIDAS = [7, 18, 29, 40, 51];
const FILA_LENTA = 62;
const CASILLAS_ID = ['G1', 'G2', 'G3', 'G4', 'G5'];
const CASILLA_ID_LENTA = 'G6';
const FILAS_POR_COMIDA = 8;
const FILAS_PREVIAS = [3, 4, 5];
const FILAS_ACTIVIDAD = [64, 65, 66, 67];
/** Títulos de la plantilla original, en el orden de los bloques. */
const NOMBRES_PLANTILLA = ['Desayuno', 'Media mañana', 'Comida', 'Merienda', 'Cena'];
const NOMBRE_LENTA_PLANTILLA = 'Insulina lenta';
const SIN_USAR = '(sin usar)';

const CABECERA = ['Fecha', 'Momento', 'Tipo', 'Hora', 'Hora fin', 'Glucemia', 'Glucemia al acabar', 'Flecha', 'Unidades', 'Origen', 'Alimento o actividad', 'Raciones', 'Nota'] as const;
type Columna = (typeof CABECERA)[number];
type Hoja = Map<string, string>;

/* ------------------------------ lectura ------------------------------ */

const interpretar = (xml: string): Document => new DOMParser().parseFromString(xml, 'application/xml');
const elementos = (nodo: Document | Element, etiqueta: string): Element[] => Array.from(nodo.getElementsByTagNameNS('*', etiqueta));
const textoDe = (nodo: Element): string => elementos(nodo, 't').map((t) => t.textContent ?? '').join('');

/** Ruta dentro del ZIP de cada hoja, por nombre de pestaña. */
async function rutasDeHojas(zip: Zip): Promise<Map<string, string>> {
  const libro = await leerTexto(zip, 'xl/workbook.xml');
  const relaciones = await leerTexto(zip, 'xl/_rels/workbook.xml.rels');
  if (!libro || !relaciones) throw new Error('El archivo no es un Excel (.xlsx) válido.');
  const destinos = new Map(elementos(interpretar(relaciones), 'Relationship').map((r) => [r.getAttribute('Id'), (r.getAttribute('Target') ?? '').replace(/^\/?(xl\/)?/, 'xl/')]));
  const rutas = new Map<string, string>();
  for (const hoja of elementos(interpretar(libro), 'sheet')) {
    const id = Array.from(hoja.attributes).find((atributo) => atributo.localName === 'id' || atributo.name === 'r:id')?.value ?? null;
    rutas.set(hoja.getAttribute('name') ?? '', destinos.get(id) ?? '');
  }
  return rutas;
}

async function leerHoja(zip: Zip, ruta: string, compartidos: readonly string[]): Promise<Hoja> {
  const hoja: Hoja = new Map();
  const xml = await leerTexto(zip, ruta);
  if (!xml) return hoja;
  for (const casilla of elementos(interpretar(xml), 'c')) {
    const tipo = casilla.getAttribute('t');
    const valor = elementos(casilla, 'v')[0]?.textContent ?? '';
    const texto = (tipo === 's' ? (compartidos[Number(valor)] ?? '') : tipo === 'inlineStr' ? textoDe(casilla) : tipo === 'b' ? (valor === '1' ? 'VERDADERO' : 'FALSO') : valor).trim();
    if (texto !== '') hoja.set(casilla.getAttribute('r') ?? '', texto);
  }
  return hoja;
}

/** Excel guarda las horas como fracción de día (0,34375 = 8:15). Lo que no lo sea se deja igual para que lo valide `leerFilas`. */
function textoHora(texto: string): string {
  if (!/^\d+(\.\d+)?(E-?\d+)?$/i.test(texto)) return texto;
  const minutos = Math.round(Number(texto) * 1440);
  return minutos < 1440 ? `${Math.floor(minutos / 60)}:${String(minutos % 60).padStart(2, '0')}` : texto;
}
/** «↗ Sube» → «Sube». */
const textoFlecha = (texto: string): string => texto.replace(/^[↑↗→↘↓]\uFE0F?\s+/, '');
const rellenar = (n: number): string => String(n).padStart(2, '0');

export async function leerExcelMensual(archivo: ArrayBuffer, contexto: ContextoLectura): Promise<ResultadoLectura> {
  const zip = abrirZip(archivo);
  const rutas = await rutasDeHojas(zip);
  const xmlCompartidos = await leerTexto(zip, 'xl/sharedStrings.xml');
  const compartidos = xmlCompartidos ? elementos(interpretar(xmlCompartidos), 'si').map(textoDe) : [];
  const hojaDe = (nombre: string): Promise<Hoja> => leerHoja(zip, rutas.get(nombre) ?? '', compartidos);

  const conError = (mensaje: string): ResultadoLectura => ({ ...resultadoVacio(), errores: [{ fila: 0, lugar: 'Archivo', mensaje }] });
  const listas = await hojaDe('Listas');
  if (listas.get('E1') !== MARCA_PLANTILLA) return conError('Este Excel no es la plantilla mensual de GlucoKid. Descárgala con el botón de arriba. Si es la plantilla antigua, guárdala como CSV y sube el CSV.');
  if (Number(listas.get('F1')) !== VERSION_PLANTILLA) return conError('Este Excel es de otra versión de la plantilla. Descarga la actual y copia en ella las anotaciones.');

  const inicio = await hojaDe('Inicio');
  const mes = MESES.indexOf(inicio.get('C4') ?? '') + 1;
  const anio = Number(inicio.get('C5'));
  if (!mes || !Number.isInteger(anio) || anio < 2000 || anio > 2100) return conError('Falta el mes o el año en la pestaña «Inicio». Elígelos, guarda el Excel y vuelve a subirlo.');

  const filas: string[][] = [[...CABECERA]];
  const lugares: string[] = ['Cabecera'];
  const erroresDePestania: ResultadoLectura['errores'] = [];
  const diasNoValidos: string[] = [];
  const diasDelMes = new Date(Date.UTC(anio, mes, 0)).getUTCDate();

  for (let numero = 1; numero <= 31; numero++) {
    const nombre = String(numero);
    if (!rutas.has(nombre)) {
      erroresDePestania.push({ fila: 0, lugar: `Pestaña ${nombre}`, mensaje: 'Falta esta pestaña (borrada o con otro nombre), así que ese día no se ha leído.' });
      continue;
    }
    const fecha = `${anio}-${rellenar(mes)}-${rellenar(numero)}`;
    const delDia = filasDelDia(await hojaDe(nombre), fecha, listas);
    if (!delDia.length) continue;
    if (numero > diasDelMes) {
      erroresDePestania.push({ fila: 0, lugar: `Pestaña ${nombre}`, mensaje: `Tiene anotaciones, pero ${MESES[mes - 1].toLowerCase()} de ${anio} no tiene día ${nombre}. ¿Es correcto el mes de «Inicio»?` });
      continue;
    }
    if (fecha > contexto.hoy) {
      erroresDePestania.push({ fila: 0, lugar: `Pestaña ${nombre}`, fecha, mensaje: 'La fecha es futura. ¿Son correctos el mes y el año de «Inicio»?' });
      diasNoValidos.push(fecha);
      continue;
    }
    for (const { valores, lugar } of delDia) {
      filas.push(CABECERA.map((columna) => valores[columna] ?? ''));
      lugares.push(`Pestaña ${nombre}, ${lugar}`);
    }
  }
  // Copias de pestañas («5 (2)») u hojas añadidas: se avisa para que nadie dé por importado lo que no se ha leído
  for (const nombre of rutas.keys()) {
    if (/^([1-9]|[12]\d|3[01])$/.test(nombre) || ['Inicio', 'Ejemplo', 'Alimentos', 'Listas'].includes(nombre)) continue;
    if ((await hojaDe(nombre)).size) erroresDePestania.push({ fila: 0, lugar: `Pestaña «${nombre}»`, mensaje: 'No es ninguno de los días de la plantilla y no se ha leído.' });
  }

  const resultado = leerFilas(filas, contexto, lugares);
  resultado.errores = [...erroresDePestania, ...resultado.errores];
  resultado.diasConError = [...new Set([...resultado.diasConError, ...diasNoValidos])].sort();
  return resultado;
}

interface FilaDelDia {
  valores: Partial<Record<Columna, string>>;
  lugar: string;
}

function filasDelDia(hoja: Hoja, fecha: string, listas: Hoja): FilaDelDia[] {
  const filas: FilaDelDia[] = [];
  const en = (casilla: string): string => hoja.get(casilla) ?? '';
  /** Añade la fila solo si alguna de sus casillas está rellena. */
  const poner = (lugar: string, fijos: Partial<Record<Columna, string>>, leidos: Partial<Record<Columna, string>>): void => {
    if (Object.values(leidos).some((valor) => valor !== '')) filas.push({ lugar, valores: { Fecha: fecha, ...fijos, ...leidos } });
  };
  const mediciones = (momento: string, titulo: string, numeros: readonly number[]): void => {
    for (const n of numeros) {
      poner(`${titulo}, medición de la fila ${n}`, { Momento: momento, Tipo: 'Intermedia' }, {
        Hora: textoHora(en(`G${n}`)), Glucemia: en(`H${n}`), Flecha: textoFlecha(en(`I${n}`)), Origen: en(`J${n}`), Raciones: en(`K${n}`), Nota: en(`L${n}`),
      });
    }
  };
  const pinchazo = (momento: string, titulo: string, fila: number): void =>
    poner(`${titulo}, pinchazo`, { Momento: momento, Tipo: 'Insulina' }, {
      Hora: textoHora(en(`B${fila + 1}`)), Glucemia: en(`B${fila + 2}`), Flecha: textoFlecha(en(`B${fila + 3}`)), Unidades: en(`B${fila + 4}`),
    });

  mediciones('Antes del desayuno', 'Antes del desayuno', FILAS_PREVIAS);
  FILAS_COMIDAS.forEach((fila, indice) => {
    const momento = listas.get(CASILLAS_ID[indice]) ?? '';
    const titulo = en(`A${fila}`);
    const lineas = Array.from({ length: FILAS_POR_COMIDA }, (_, i) => fila + 2 + i);
    pinchazo(momento, titulo, fila);
    poner(`${titulo}, empieza a comer`, { Momento: momento, Tipo: 'Empieza a comer' }, { Hora: textoHora(en(`B${fila + 5}`)) });
    for (const n of lineas) poner(`${titulo}, alimento de la fila ${n}`, { Momento: momento, Tipo: 'Alimento' }, { 'Alimento o actividad': en(`D${n}`), Raciones: en(`E${n}`) });
    poner(`${titulo}, al terminar`, { Momento: momento, Tipo: 'Fin de comida' }, { Hora: textoHora(en(`B${fila + 6}`)), Glucemia: en(`B${fila + 7}`), Flecha: textoFlecha(en(`B${fila + 8}`)) });
    mediciones(momento, titulo, lineas);
  });
  pinchazo(listas.get(CASILLA_ID_LENTA) ?? '', en(`A${FILA_LENTA}`), FILA_LENTA);
  for (const n of FILAS_ACTIVIDAD) {
    poner(`actividad de la fila ${n}`, { Tipo: 'Actividad' }, {
      'Alimento o actividad': en(`D${n}`), Hora: textoHora(en(`E${n}`)), 'Hora fin': textoHora(en(`G${n}`)), Glucemia: en(`H${n}`), Flecha: textoFlecha(en(`I${n}`)),
      'Glucemia al acabar': en(`J${n}`), Raciones: en(`K${n}`), Nota: en(`L${n}`),
    });
  }
  return filas;
}

/* ------------------------------ plantilla con el catálogo ------------------------------ */

const escapar = (texto: string): string =>
  // eslint-disable-next-line no-control-regex
  texto.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const desescapar = (texto: string): string => texto.replace(/&#(\d+);/g, (_, codigo: string) => String.fromCodePoint(Number(codigo))).replace(/&amp;/g, '&');

/** Administraciones de Ajustes que caben en la plantilla (5 de rápida y 1 lenta) y las que no. */
export function repartirAdministraciones(injections: readonly InjectionDef[]): { rapidas: InjectionDef[]; lenta?: InjectionDef; fuera: InjectionDef[] } {
  const rapidas = injections.filter((pauta) => pauta.kind === 'rapida');
  const lentas = injections.filter((pauta) => pauta.kind === 'lenta');
  return { rapidas: rapidas.slice(0, FILAS_COMIDAS.length), lenta: lentas[0], fuera: [...rapidas.slice(FILAS_COMIDAS.length), ...lentas.slice(1)] };
}

/** Pone en la plantilla los alimentos del catálogo (desplegable y hoja «Alimentos») y los nombres de las administraciones. */
export async function personalizarPlantilla(plantilla: ArrayBuffer, foods: readonly Food[], injections: readonly InjectionDef[], gramosPorRacion: number): Promise<Blob> {
  const zip = abrirZip(plantilla);
  const rutas = await rutasDeHojas(zip);
  const cambiar = async (ruta: string, cambio: (xml: string) => string): Promise<void> => {
    const xml = await leerTexto(zip, ruta);
    if (xml === null) throw new Error('La plantilla está incompleta.');
    await ponerTexto(zip, ruta, cambio(xml));
  };
  const texto = (casilla: string, valor: string, estilo = ''): string => `<c r="${casilla}"${estilo} t="inlineStr"><is><t xml:space="preserve">${escapar(valor)}</t></is></c>`;

  // Administraciones: se cambian los títulos de todas las pestañas; los ids van en la hoja oculta
  const { rapidas, lenta } = repartirAdministraciones(injections);
  const titulos = new Map<string, string>([['Gramos por ración (10 g de hidratos)', `Gramos por ración (${gramosPorRacion} g de hidratos)`]]);
  NOMBRES_PLANTILLA.forEach((original, i) => {
    const nombre = rapidas[i]?.name ?? SIN_USAR;
    titulos.set(original.toUpperCase(), nombre.toUpperCase());
    titulos.set(`Mediciones después de: ${original.toLowerCase()}`, `Mediciones después de: ${nombre.toLowerCase()}`);
  });
  titulos.set(NOMBRE_LENTA_PLANTILLA.toUpperCase(), (lenta?.name ?? SIN_USAR).toUpperCase());
  const ponerTitulos = (xml: string): string =>
    xml.replace(/(<t(?: [^>]*)?>)([^<]*)(<\/t>)/g, (todo, abre: string, valor: string, cierra: string) => {
      const nuevo = titulos.get(desescapar(valor));
      return nuevo === undefined ? todo : abre + escapar(nuevo) + cierra;
    });
  // Los textos están en cada hoja o, si la plantilla se ha guardado con Excel, en una lista compartida
  const conTextos = zip.has('xl/sharedStrings.xml') ? ['xl/sharedStrings.xml'] : [...rutas].filter(([nombre]) => nombre !== 'Listas' && nombre !== 'Inicio').map(([, ruta]) => ruta);
  for (const ruta of conTextos) await cambiar(ruta, ponerTitulos);
  await cambiar(rutas.get('Listas') ?? '', (xml) =>
    [...CASILLAS_ID.map((casilla, i) => [casilla, rapidas[i]?.id ?? ''] as const), [CASILLA_ID_LENTA, lenta?.id ?? ''] as const].reduce(
      (hoja, [casilla, id]) => hoja.replace(new RegExp(`<c r="${casilla}"[^>]*?(?:/>|>[\\s\\S]*?</c>)`), () => texto(casilla, id)),
      xml,
    ),
  );

  // Alimentos: se conservan la cabecera y los estilos de la primera fila de datos
  const alimentos = [...foods].filter((alimento) => alimento.name.trim()).sort((a, b) => a.name.localeCompare(b.name, 'es'));
  await cambiar(rutas.get('Alimentos') ?? '', (xml) => {
    const estilos = ['A', 'B', 'C', 'D'].map((columna) => {
      const s = new RegExp(`<c r="${columna}2"[^>]*? s="(\\d+)"`).exec(xml)?.[1];
      return s ? ` s="${s}"` : '';
    });
    const cabecera = /<row r="1"[\s\S]*?<\/row>/.exec(xml)?.[0] ?? '';
    const filas = alimentos.map((alimento, i) => {
      const n = i + 2;
      const hidratos = alimento.carbsPer100g;
      const gramos = hidratos > 0 ? `<c r="D${n}"${estilos[3]}><v>${Math.round((gramosPorRacion * 100) / hidratos)}</v></c>` : texto(`D${n}`, 'sin hidratos', estilos[3]);
      return `<row r="${n}">${texto(`A${n}`, alimento.name, estilos[0])}${texto(`B${n}`, alimento.group, estilos[1])}<c r="C${n}"${estilos[2]}><v>${hidratos}</v></c>${gramos}</row>`;
    });
    return xml.replace(/<dimension [^>]*\/>/, '').replace(/<sheetData>[\s\S]*<\/sheetData>/, () => `<sheetData>${cabecera}${filas.join('')}</sheetData>`);
  });
  await cambiar('xl/workbook.xml', (xml) => xml.replace(/(<definedName name="ListaAlimentos"[^>]*>)[^<]*/, `$1Alimentos!$$A$$2:$$A$$${Math.max(2, alimentos.length + 1)}`));
  return cerrarZip(zip);
}
