export const rellenarConCero = (numero: number): string => String(numero).padStart(2, '0');

/** Fecha local en formato YYYY-MM-DD (no UTC, para que "hoy" sea el de verdad). */
export function fechaATexto(fecha: Date): string {
  return `${fecha.getFullYear()}-${rellenarConCero(fecha.getMonth() + 1)}-${rellenarConCero(fecha.getDate())}`;
}

export function fechaDeHoy(): string {
  return fechaATexto(new Date());
}

export function textoAFecha(texto: string): Date {
  const [anio, mes, dia] = texto.split('-').map(Number);
  return new Date(anio, mes - 1, dia);
}

export function addDays(fechaTexto: string, numeroDeDias: number): string {
  const fecha = textoAFecha(fechaTexto);
  fecha.setDate(fecha.getDate() + numeroDeDias);
  return fechaATexto(fecha);
}

export function nowTime(): string {
  const ahora = new Date();
  return `${rellenarConCero(ahora.getHours())}:${rellenarConCero(ahora.getMinutes())}`;
}

export function uid(): string {
  const criptografia = globalThis.crypto;
  if (criptografia && typeof criptografia.randomUUID === 'function') return criptografia.randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export function round(valor: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(valor * factor) / factor;
}

/** Formato español: 4,5 */
export function formatearNumero(numero: number | null | undefined, maxDecimals = 2): string {
  if (numero === null || numero === undefined || Number.isNaN(numero)) return '—';
  return numero.toLocaleString('es-ES', { maximumFractionDigits: maxDecimals });
}

const FRACCIONES: Record<number, string> = { 0.25: '¼', 0.5: '½', 0.75: '¾' };

/** Raciones con los cuartos como fracción: «0», «¼», «1½», «2¾». Cualquier otro decimal va en número: «0,3». */
export function formatearRaciones(cantidad: number): string {
  const enteras = Math.floor(cantidad);
  const fraccion = FRACCIONES[cantidad - enteras];
  if (!fraccion) return formatearNumero(cantidad, 2);
  return enteras ? `${enteras}${fraccion}` : fraccion;
}

export function clone<T>(valor: T): T {
  return JSON.parse(JSON.stringify(valor)) as T;
}

/** JSON con las claves ordenadas: sirve para comparar objetos aunque Firestore reordene los campos. */
export function jsonCanonico(entrada: unknown): string {
  return JSON.stringify(entrada, (_clave, valor) =>
    valor && typeof valor === 'object' && !Array.isArray(valor)
      ? Object.fromEntries(Object.entries(valor as Record<string, unknown>).sort(([primeraClave], [segundaClave]) => primeraClave.localeCompare(segundaClave)))
      : valor,
  );
}

/** "Menú del colegio" → "menu-del-colegio" */
export function slugify(texto: string): string {
  return (
    texto
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'documento'
  );
}

/**
 * Horas de margen tras la medianoche durante las que el día anterior todavía se puede completar
 * (p. ej. la «medición post cena» suele hacerse pasada la medianoche). Pon 0 para cerrar justo a las 00:00.
 */
export const CLOSE_GRACE_HOURS = 3;

/** ¿Es un día pasado ya cerrado (solo lectura)? Los días de hoy y futuros siempre se pueden editar. */
export function isClosedDay(date: string, ahora: Date = new Date()): boolean {
  return date < fechaATexto(new Date(ahora.getTime() - CLOSE_GRACE_HOURS * 3600 * 1000));
}
