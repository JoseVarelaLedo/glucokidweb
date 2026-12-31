// Función programada de Netlify: envía los avisos de cambio de sensor aunque la app esté cerrada (ver doc/PUSH.md).
// Usa las mismas variables de entorno que notify.mjs. Si no existen, no hace nada.
import { sendSensorExpiryNotices } from '../lib/sensor-expiry-notify-core.mjs';

// Las horas anotadas en la app son locales; el servidor funciona en UTC.
process.env.TZ = 'Europe/Madrid';

export const config = { schedule: '*/5 * * * *' };

function readCredentials() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) return JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8'));
  const { FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY } = process.env;
  if (!FIREBASE_PROJECT_ID || !FIREBASE_CLIENT_EMAIL || !FIREBASE_PRIVATE_KEY) return null;
  return { project_id: FIREBASE_PROJECT_ID, client_email: FIREBASE_CLIENT_EMAIL, private_key: FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n') };
}

async function connectToFirebase(credentials) {
  const [firebaseApp, { getFirestore }, { getMessaging }] = await Promise.all([
    import('firebase-admin/app'),
    import('firebase-admin/firestore'),
    import('firebase-admin/messaging'),
  ]);
  const app = firebaseApp.getApps().length ? firebaseApp.getApp() : firebaseApp.initializeApp({ credential: firebaseApp.cert(credentials) });
  return { firestore: getFirestore(app), messaging: getMessaging(app) };
}

function createDependencies({ firestore, messaging }) {
  const lastNoticeDocument = (space) => firestore.doc(`users/${space}/config/sensorExpiryNotice`);
  return {
    listProfiles: async () => (await firestore.collection('users').get()).docs.map((document) => ({ ...document.data(), id: document.id })),
    getSettings: async (space) => (await firestore.doc(`users/${space}/config/settings`).get()).data() ?? null,
    getLastNoticeKey: async (space) => (await lastNoticeDocument(space).get()).get('lastNoticeKey') ?? null,
    setLastNoticeKey: (space, lastNoticeKey) => lastNoticeDocument(space).set({ lastNoticeKey, sentAt: Date.now() }),
    listDevices: async (space) =>
      (await firestore.collection(`users/${space}/devices`).get()).docs.map((document) => ({ id: document.id, token: document.get('token') })),
    send: async (tokens, data) => {
      const { responses } = await messaging.sendEachForMulticast({ tokens, data, webpush: { headers: { Urgency: 'high', TTL: '3600' } } });
      return responses.map((response) => ({ ok: response.success, code: response.error?.code }));
    },
    removeDevices: (space, deviceIds) => Promise.all(deviceIds.map((deviceId) => firestore.doc(`users/${space}/devices/${deviceId}`).delete())),
  };
}

export default async () => {
  let credentials;
  try {
    credentials = readCredentials();
  } catch {
    console.error('Credenciales de Firebase no válidas (FIREBASE_SERVICE_ACCOUNT).');
    return;
  }
  if (!credentials) {
    console.log('Avisos de sensor sin configurar: falta FIREBASE_SERVICE_ACCOUNT.');
    return;
  }
  const { sent, errors } = await sendSensorExpiryNotices(createDependencies(await connectToFirebase(credentials)));
  if (sent) console.log(`Avisos de sensor enviados: ${sent}`);
  for (const error of errors) console.error('Error enviando avisos de sensor:', error);
};
