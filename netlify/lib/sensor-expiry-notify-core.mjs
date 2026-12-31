// Lógica de los avisos de cambio de sensor con la app cerrada, sin dependencias de Firebase (se inyectan), para poder probarla.
//
// Cada pocos minutos se mira, niño por niño, si toca un aviso (las mismas reglas que usa la app: src/app/core/sensor-expiry.ts)
// y se envía UNA vez a los dispositivos de todos sus cuidadores.
import { sensorExpiry, sensorExpiryKey, sensorExpiryText, sensorExpiryTitle } from '../../src/app/core/sensor-expiry.ts';

const DEAD_TOKEN_CODES = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token']);

/** Un espacio con datos propios es una cuenta activa que no está enlazada a los datos de otra. */
const hasOwnData = (profile) => profile.active !== false && (!profile.dataUid || profile.dataUid === profile.id);

/** Nombre del niño; si falta, el de la cuenta, salvo que sea administrador (una persona, no el niño). */
const kidNameOf = (profile) => String(profile.kidName || (profile.role === 'admin' ? '' : profile.name) || '').trim().slice(0, 60);

/**
 * deps: listProfiles() → [{id, ...perfil}] · getSettings(space) → ajustes | null · getLastNoticeKey(space) → texto | null ·
 *       setLastNoticeKey(space, key) · listDevices(space) → [{id, token}] · send(tokens, data) → [{ok, code}] · removeDevices(space, ids)
 */
export async function sendSensorExpiryNotices(deps, now = new Date()) {
  const profiles = (await deps.listProfiles()).filter(hasOwnData);
  // un fallo con un niño no debe dejar sin avisos a los demás
  const results = await Promise.allSettled(profiles.map((profile) => notifySpace(profile, deps, now)));
  return {
    sent: results.reduce((total, result) => total + (result.status === 'fulfilled' ? result.value : 0), 0),
    errors: results.filter((result) => result.status === 'rejected').map((result) => String(result.reason?.message ?? result.reason)),
  };
}

async function notifySpace(profile, deps, now) {
  const settings = await deps.getSettings(profile.id);
  const expiry = sensorExpiry(now, settings?.sensors, settings?.sensorChangeTimes);
  // «caducado» se deja al banner de la app: aquí solo van los avisos previos
  if (!expiry || expiry.state === 'caducado') return 0;

  const noticeKey = sensorExpiryKey(expiry);
  if ((await deps.getLastNoticeKey(profile.id)) === noticeKey) return 0;

  const devicesByToken = new Map((await deps.listDevices(profile.id)).filter((device) => typeof device.token === 'string').map((device) => [device.token, device]));
  const devices = [...devicesByToken.values()];
  if (!devices.length) return 0;

  const kidName = kidNameOf(profile);
  const results = await deps.send(
    devices.map((device) => device.token),
    {
      id: `sensor-expiry|${profile.id}|${noticeKey}`, // la misma etiqueta que usa la app: nunca salen dos iguales
      kind: 'sensor',
      title: `⏰ ${sensorExpiryTitle(expiry)}${kidName ? ` (${kidName})` : ''}`,
      body: sensorExpiryText(expiry, now),
    },
  );
  const sent = results.filter((result) => result.ok).length;
  // si no ha llegado a nadie no se da por enviado: se reintenta en la siguiente ejecución
  if (sent) await deps.setLastNoticeKey(profile.id, noticeKey);

  const deadDeviceIds = devices.filter((_, index) => !results[index].ok && DEAD_TOKEN_CODES.has(results[index].code)).map((device) => device.id);
  if (deadDeviceIds.length) await deps.removeDevices(profile.id, deadDeviceIds).catch(() => undefined);
  return sent;
}
