/**
 * Lo mínimo para abrir y retocar un .xlsx (que es un ZIP con XML dentro) sin añadir ninguna librería.
 * Usa la descompresión que ya traen los navegadores. No admite archivos con contraseña.
 */
const FIRMA_LOCAL = 0x04034b50;
const FIRMA_CENTRAL = 0x02014b50;
const FIRMA_FIN = 0x06054b50;
/** Tope de cada pieza descomprimida, para que un archivo dañado no agote la memoria. */
const MAX_PIEZA_BYTES = 30 * 1024 * 1024;

interface EntradaZip {
  nombre: string;
  metodo: number;
  crc: number;
  tamanioOriginal: number;
  datos: Uint8Array<ArrayBuffer>;
}
export type Zip = Map<string, EntradaZip>;

export function abrirZip(archivo: ArrayBuffer): Zip {
  const vista = new DataView(archivo);
  const noValido = (): Error => new Error('El archivo no es un Excel (.xlsx) válido o tiene contraseña.');
  let fin = archivo.byteLength - 22;
  while (fin >= 0 && vista.getUint32(fin, true) !== FIRMA_FIN) fin--;
  if (fin < 0) throw noValido();
  const zip: Zip = new Map();
  let posicion = vista.getUint32(fin + 16, true);
  for (let restantes = vista.getUint16(fin + 10, true); restantes > 0; restantes--) {
    if (posicion + 46 > archivo.byteLength || vista.getUint32(posicion, true) !== FIRMA_CENTRAL) throw noValido();
    const comprimido = vista.getUint32(posicion + 20, true);
    const largoNombre = vista.getUint16(posicion + 28, true);
    const local = vista.getUint32(posicion + 42, true);
    if (local + 30 > archivo.byteLength) throw noValido();
    const inicio = local + 30 + vista.getUint16(local + 26, true) + vista.getUint16(local + 28, true);
    if (inicio + comprimido > archivo.byteLength) throw noValido();
    const nombre = new TextDecoder().decode(new Uint8Array(archivo, posicion + 46, largoNombre));
    zip.set(nombre, {
      nombre,
      metodo: vista.getUint16(posicion + 10, true),
      crc: vista.getUint32(posicion + 16, true),
      tamanioOriginal: vista.getUint32(posicion + 24, true),
      datos: new Uint8Array(archivo, inicio, comprimido),
    });
    posicion += 46 + largoNombre + vista.getUint16(posicion + 30, true) + vista.getUint16(posicion + 32, true);
  }
  return zip;
}

export async function leerTexto(zip: Zip, nombre: string): Promise<string | null> {
  const entrada = zip.get(nombre);
  if (!entrada) return null;
  if (entrada.tamanioOriginal > MAX_PIEZA_BYTES) throw new Error('El Excel es demasiado grande.');
  if (entrada.metodo === 0) return new TextDecoder().decode(entrada.datos);
  if (entrada.metodo !== 8) throw new Error('El Excel usa un formato de compresión que no se puede leer.');
  if (typeof DecompressionStream === 'undefined') throw new Error('Este navegador es demasiado antiguo para leer archivos de Excel. Actualízalo o usa otro.');
  return new Response(new Blob([entrada.datos]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
}

/** Sustituye el contenido de una pieza. */
export async function ponerTexto(zip: Zip, nombre: string, texto: string): Promise<void> {
  if (typeof CompressionStream === 'undefined') throw new Error('Este navegador es demasiado antiguo para preparar archivos de Excel. Actualízalo o usa otro.');
  const original = new TextEncoder().encode(texto);
  const datos = new Uint8Array(await new Response(new Blob([original]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  zip.set(nombre, { nombre, metodo: 8, crc: crc32(original), tamanioOriginal: original.length, datos });
}

export function cerrarZip(zip: Zip): Blob {
  const partes: Uint8Array<ArrayBuffer>[] = [];
  const centrales: Uint8Array<ArrayBuffer>[] = [];
  let posicion = 0;
  for (const entrada of zip.values()) {
    const nombre = new TextEncoder().encode(entrada.nombre);
    const local = new DataView(new ArrayBuffer(30));
    const central = new DataView(new ArrayBuffer(46));
    local.setUint32(0, FIRMA_LOCAL, true);
    central.setUint32(0, FIRMA_CENTRAL, true);
    central.setUint16(4, 20, true);
    // campos comunes a las dos cabeceras (la central va desplazada 2 bytes)
    for (const [cabecera, base] of [[local, 4], [central, 6]] as const) {
      cabecera.setUint16(base, 20, true);
      cabecera.setUint16(base + 2, 0x0800, true); // nombres en UTF-8
      cabecera.setUint16(base + 4, entrada.metodo, true);
      cabecera.setUint16(base + 8, 0x21, true); // fecha fija: 01/01/1980
      cabecera.setUint32(base + 10, entrada.crc, true);
      cabecera.setUint32(base + 14, entrada.datos.length, true);
      cabecera.setUint32(base + 18, entrada.tamanioOriginal, true);
      cabecera.setUint16(base + 22, nombre.length, true);
    }
    central.setUint32(42, posicion, true);
    partes.push(new Uint8Array(local.buffer), nombre, entrada.datos);
    centrales.push(new Uint8Array(central.buffer), nombre);
    posicion += 30 + nombre.length + entrada.datos.length;
  }
  const tamanioCentral = centrales.reduce((total, parte) => total + parte.length, 0);
  const fin = new DataView(new ArrayBuffer(22));
  fin.setUint32(0, FIRMA_FIN, true);
  fin.setUint16(8, zip.size, true);
  fin.setUint16(10, zip.size, true);
  fin.setUint32(12, tamanioCentral, true);
  fin.setUint32(16, posicion, true);
  return new Blob([...partes, ...centrales, new Uint8Array(fin.buffer)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}

function crc32(datos: Uint8Array): number {
  let crc = ~0;
  for (const byte of datos) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}
