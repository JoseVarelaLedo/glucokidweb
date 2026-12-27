/**
 * Caducidad del sensor. Cada sensor dura 15 días naturales: el día del cambio es el día 1 y el último es el día 15.
 * Se avisa el día anterior al último (día 14: «mañana es el último día»), se repite el último día («hoy») y, si se pasa sin anotar
 * el cambio, se sigue avisando de que ha caducado. Solo se conoce la caducidad si el cambio de sensor se ha anotado (pestaña Sensor).
 */
import { daysBetween } from './calibration';

/** Duración del sensor en días naturales (el día del cambio cuenta como el día 1). */
export const SENSOR_LIFE_DAYS = 15;
/** Cuántos días antes del último día empieza el aviso (1 = el día anterior a ese último día). */
export const SENSOR_WARN_DAYS_BEFORE = 1;
/** Pasado este número de días desde el último día ya no se avisa (probablemente falta anotar un cambio, o se dejó de usar). */
export const SENSOR_EXPIRED_GRACE_DAYS = 3;

export type SensorExpiryState = 'pronto' | 'hoy' | 'caducado';

export interface SensorExpiry {
  state: SensorExpiryState;
  /** Fecha (AAAA-MM-DD) en que se anotó el cambio de este sensor. */
  changedOn: string;
  /** Día de vida del sensor hoy (1 = día del cambio). */
  day: number;
  /** Días que faltan para el último día (0 = hoy es el último; negativo = ya pasó). */
  daysLeft: number;
}

/** Aviso que corresponde hoy, o null si no hay que avisar (o no se sabe cuándo se cambió el sensor). */
export function sensorExpiry(today: string, changes: readonly string[] | undefined): SensorExpiry | null {
  let last: string | null = null;
  for (const fecha of changes ?? []) if (fecha <= today && (last === null || fecha > last)) last = fecha;
  if (last === null) return null;
  const day = daysBetween(last, today) + 1;
  const daysLeft = SENSOR_LIFE_DAYS - day;
  if (daysLeft > SENSOR_WARN_DAYS_BEFORE || daysLeft < -SENSOR_EXPIRED_GRACE_DAYS) return null;
  return { state: daysLeft > 0 ? 'pronto' : daysLeft === 0 ? 'hoy' : 'caducado', changedOn: last, day, daysLeft };
}

export function sensorExpiryText(aviso: SensorExpiry): string {
  switch (aviso.state) {
    case 'pronto':
      return aviso.daysLeft === 1 ? 'El sensor caduca mañana: es su último día (el día 15). Ve preparando el cambio.' : `El sensor caduca en ${aviso.daysLeft} días.`;
    case 'hoy':
      return 'Hoy es el último día del sensor (día 15). Cámbialo y anota el cambio en la pestaña Sensor.';
    default:
      return `El sensor caducó hace ${-aviso.daysLeft} ${-aviso.daysLeft === 1 ? 'día' : 'días'}. Si ya lo has cambiado, anótalo en la pestaña Sensor.`;
  }
}
