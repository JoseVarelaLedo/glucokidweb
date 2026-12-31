/**
 * Caducidad del sensor y avisos para encadenar el sensor nuevo con el viejo sin quedarse sin lecturas.
 *
 * Con la HORA del cambio anotada, el sensor caduca exactamente 15 días (15 × 24 h) después de empezar a funcionar, y se avisa:
 *  1. el día anterior a la caducidad;
 *  2. 18 horas antes: hay que ir colocando el sensor nuevo;
 *  3. el mismo día en que caduca;
 *  4. 1 hora y media antes: preparar la sincronización del nuevo, que tarda 60 minutos en dar lecturas;
 *  5. 1 hora antes: momento límite para sincronizarlo.
 * Si se pasa sin anotar el cambio, se sigue avisando unos días de que ha caducado.
 *
 * Sin la hora (cambios antiguos) solo se puede avisar por días naturales: el día del cambio es el día 1 y el último, el 15.
 *
 * Este fichero no importa nada a propósito: lo usa también la función programada de Netlify que avisa con la app cerrada.
 * Todas las fechas y horas son locales.
 */

/** Duración del sensor en días. */
export const SENSOR_LIFE_DAYS = 15;
/** Horas antes de la caducidad en que hay que tener colocado el sensor nuevo. */
export const NEW_SENSOR_PLACEMENT_HOURS_BEFORE = 18;
/** Minutos que tarda el sensor nuevo en dar lecturas desde que se sincroniza: es el momento límite para sincronizarlo. */
export const NEW_SENSOR_WARMUP_MINUTES = 60;
/** Minutos antes de la caducidad en que se avisa de que se acerca la sincronización. */
export const SYNC_PREPARATION_MINUTES_BEFORE = 90;
/** Hora del día a la que empiezan los avisos «de día» (el anterior y el mismo día), para no avisar de madrugada. */
export const DAY_NOTICE_START_HOUR = 8;
/** Pasados estos días desde la caducidad ya no se avisa (probablemente falta anotar un cambio, o se dejó de usar). */
export const SENSOR_EXPIRED_GRACE_DAYS = 3;

const MILISEGUNDOS_POR_MINUTO = 60_000;
const MILISEGUNDOS_POR_HORA = 60 * MILISEGUNDOS_POR_MINUTO;
const MILISEGUNDOS_POR_DIA = 24 * MILISEGUNDOS_POR_HORA;

export type SensorExpiryState = 'dia-anterior' | 'colocar-nuevo' | 'mismo-dia' | 'preparar-sincronizacion' | 'limite-sincronizacion' | 'caducado';

export interface SensorExpiry {
  state: SensorExpiryState;
  /** Fecha (AAAA-MM-DD) en que se anotó el cambio de este sensor. */
  changedOn: string;
  /** Hora (HH:MM) del cambio, o null si se anotó solo el día. */
  changedAtTime: string | null;
  /** Instante en que caduca. Sin hora del cambio es el final del último día. */
  expiresAt: Date;
}

/** Hora válida en formato HH:MM. */
export const isValidTime = (time: string | null | undefined): time is string => !!time && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);

const dosCifras = (numero: number): string => String(numero).padStart(2, '0');
const fechaLocal = (instante: Date): string => `${instante.getFullYear()}-${dosCifras(instante.getMonth() + 1)}-${dosCifras(instante.getDate())}`;
const horaLocal = (instante: Date): string => `${dosCifras(instante.getHours())}:${dosCifras(instante.getMinutes())}`;
const restarMinutos = (instante: Date, minutos: number): Date => new Date(instante.getTime() - minutos * MILISEGUNDOS_POR_MINUTO);

/** Instante local de una fecha (más un número de días naturales) y una hora. */
function instanteLocal(fecha: string, diasDespues = 0, horas = 0, minutos = 0): Date {
  const [anio, mes, dia] = fecha.split('-').map(Number);
  return new Date(anio, mes - 1, dia + diasDespues, horas, minutos);
}

/** Cuándo caduca un sensor: 15 × 24 h después del cambio o, si no se anotó la hora, al terminar su día 15. */
export function sensorExpiresAt(changedOn: string, changedAtTime: string | null | undefined): Date {
  if (!isValidTime(changedAtTime)) return instanteLocal(changedOn, SENSOR_LIFE_DAYS);
  const [horas, minutos] = changedAtTime.split(':').map(Number);
  return new Date(instanteLocal(changedOn, 0, horas, minutos).getTime() + SENSOR_LIFE_DAYS * MILISEGUNDOS_POR_DIA);
}

/** Último cambio de sensor ya ocurrido, o null si no hay ninguno anotado. */
function lastSensorChange(now: Date, changeDates: readonly string[] | undefined): string | null {
  const hoy = fechaLocal(now);
  let ultimoCambio: string | null = null;
  for (const fecha of changeDates ?? []) if (fecha <= hoy && (ultimoCambio === null || fecha > ultimoCambio)) ultimoCambio = fecha;
  return ultimoCambio;
}

/** Aviso que corresponde ahora, o null si no hay que avisar (o no se sabe cuándo se cambió el sensor). */
export function sensorExpiry(
  now: Date,
  changeDates: readonly string[] | undefined,
  changeTimes: Readonly<Record<string, string>> | undefined,
): SensorExpiry | null {
  const changedOn = lastSensorChange(now, changeDates);
  if (changedOn === null) return null;
  const horaAnotada = changeTimes?.[changedOn];
  const changedAtTime = isValidTime(horaAnotada) ? horaAnotada : null;
  const expiresAt = sensorExpiresAt(changedOn, changedAtTime);
  const state = expiryStateAt(now, expiresAt, changedAtTime !== null);
  return state && { state, changedOn, changedAtTime, expiresAt };
}

function expiryStateAt(now: Date, expiresAt: Date, isExactTime: boolean): SensorExpiryState | null {
  const haEmpezado = (instante: Date): boolean => now.getTime() >= instante.getTime();
  if (now.getTime() - expiresAt.getTime() >= SENSOR_EXPIRED_GRACE_DAYS * MILISEGUNDOS_POR_DIA) return null;
  if (haEmpezado(expiresAt)) return 'caducado';

  if (isExactTime) {
    if (haEmpezado(restarMinutos(expiresAt, NEW_SENSOR_WARMUP_MINUTES))) return 'limite-sincronizacion';
    if (haEmpezado(restarMinutos(expiresAt, SYNC_PREPARATION_MINUTES_BEFORE))) return 'preparar-sincronizacion';
  }

  // sin hora, el último día es el anterior a la medianoche en que se da por caducado
  const ultimoDia = fechaLocal(isExactTime ? expiresAt : restarMinutos(expiresAt, 1));
  const inicioMismoDia = instanteLocal(ultimoDia, 0, DAY_NOTICE_START_HOUR);
  if (haEmpezado(inicioMismoDia)) return 'mismo-dia';
  if (isExactTime && haEmpezado(restarMinutos(expiresAt, NEW_SENSOR_PLACEMENT_HOURS_BEFORE * 60))) return 'colocar-nuevo';
  return haEmpezado(instanteLocal(ultimoDia, -1, DAY_NOTICE_START_HOUR)) ? 'dia-anterior' : null;
}

/** Identifica un aviso concreto: cambia con el sensor, con su hora y con cada etapa. */
export const sensorExpiryKey = (aviso: SensorExpiry): string => `${aviso.changedOn}T${aviso.changedAtTime ?? 'sin-hora'}|${aviso.state}`;

/** «hoy a las 16:00», «mañana a las 09:30»… */
function momentoRelativo(instante: Date, now: Date): string {
  const hoy = fechaLocal(now);
  const fecha = fechaLocal(instante);
  const dia = fecha === hoy ? 'hoy' : fecha === fechaLocal(instanteLocal(hoy, 1)) ? 'mañana' : fecha === fechaLocal(instanteLocal(hoy, -1)) ? 'ayer' : `el ${instante.getDate()}/${instante.getMonth() + 1}`;
  return `${dia} a las ${horaLocal(instante)}`;
}

export function sensorExpiryTitle(aviso: SensorExpiry): string {
  switch (aviso.state) {
    case 'colocar-nuevo':
      return 'Coloca el sensor nuevo';
    case 'preparar-sincronizacion':
      return 'Prepara la sincronización del sensor nuevo';
    case 'limite-sincronizacion':
      return 'Sincroniza ya el sensor nuevo';
    case 'caducado':
      return 'Sensor caducado';
    default:
      return 'Caduca el sensor';
  }
}

export function sensorExpiryText(aviso: SensorExpiry, now: Date): string {
  if (aviso.changedAtTime === null) return textWithoutTime(aviso, now);
  const caducidad = momentoRelativo(aviso.expiresAt, now);
  const momentoColocacion = restarMinutos(aviso.expiresAt, NEW_SENSOR_PLACEMENT_HOURS_BEFORE * 60);
  const limiteSincronizacion = momentoRelativo(restarMinutos(aviso.expiresAt, NEW_SENSOR_WARMUP_MINUTES), now);
  switch (aviso.state) {
    case 'dia-anterior':
      return `El sensor caduca ${caducidad}. El nuevo tiene que estar colocado, como muy tarde, ${momentoRelativo(momentoColocacion, now)} (${NEW_SENSOR_PLACEMENT_HOURS_BEFORE} horas antes).`;
    case 'colocar-nuevo':
      return `Quedan menos de ${NEW_SENSOR_PLACEMENT_HOURS_BEFORE} horas de sensor: caduca ${caducidad}. Ve colocando el nuevo; habrá que sincronizarlo, como muy tarde, ${limiteSincronizacion}.`;
    case 'mismo-dia':
      return `El sensor caduca ${caducidad}. ${
        now.getTime() >= momentoColocacion.getTime() ? 'El nuevo ya debería estar colocado' : `Coloca el nuevo ${momentoRelativo(momentoColocacion, now)}`
      }; sincronízalo, como muy tarde, ${limiteSincronizacion}.`;
    case 'preparar-sincronizacion':
      return `El sensor caduca ${caducidad}. El nuevo tarda ${NEW_SENSOR_WARMUP_MINUTES} minutos en funcionar: sincronízalo, como muy tarde, ${limiteSincronizacion}.`;
    case 'limite-sincronizacion':
      return `Sincroniza ya el sensor nuevo: el viejo caduca ${caducidad} y el nuevo tarda ${NEW_SENSOR_WARMUP_MINUTES} minutos en funcionar. Después, anota el cambio en la pestaña Sensor.`;
    default:
      return `El sensor caducó ${caducidad}. Si ya lo has cambiado, anótalo en la pestaña Sensor.`;
  }
}

/** Texto cuando solo se conoce el día del cambio. */
function textWithoutTime(aviso: SensorExpiry, now: Date): string {
  const ultimoDia = fechaLocal(restarMinutos(aviso.expiresAt, 1));
  const pedirHora = 'Añade la hora del cambio en la pestaña Sensor para recibir los avisos a su hora.';
  if (aviso.state === 'caducado') {
    const diasPasados = Math.round((instanteLocal(fechaLocal(now)).getTime() - instanteLocal(ultimoDia).getTime()) / MILISEGUNDOS_POR_DIA);
    return `El último día del sensor fue hace ${diasPasados} ${diasPasados === 1 ? 'día' : 'días'}. Si ya lo has cambiado, anótalo en la pestaña Sensor.`;
  }
  return fechaLocal(now) === ultimoDia
    ? `Hoy es el último día del sensor (día ${SENSOR_LIFE_DAYS}). ${pedirHora}`
    : `Mañana es el último día del sensor (día ${SENSOR_LIFE_DAYS}). ${pedirHora}`;
}
