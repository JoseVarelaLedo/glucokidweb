import type { FirebaseApp } from 'firebase/app';
import type { Firestore } from 'firebase/firestore';
import { firebaseConfig } from './firebase.config';

let appPromise: Promise<FirebaseApp> | undefined;
let dbPromise: Promise<Firestore> | undefined;

/** Carga Firebase bajo demanda para que no pese en el arranque del modo local. */
export function getFirebaseApp(): Promise<FirebaseApp> {
  appPromise ??= import('firebase/app').then((modulo) => (modulo.getApps().length ? modulo.getApp() : modulo.initializeApp(firebaseConfig)));
  return appPromise;
}

/** Instancia única de Firestore (con caché offline) compartida por toda la app. */
export function getDb(): Promise<Firestore> {
  dbPromise ??= (async () => {
    const aplicacion = await getFirebaseApp();
    const firestore = await import('firebase/firestore');
    try {
      return firestore.initializeFirestore(aplicacion, {
        localCache: firestore.persistentLocalCache({ tabManager: firestore.persistentMultipleTabManager() }),
      });
    } catch {
      return firestore.getFirestore(aplicacion);
    }
  })();
  return dbPromise;
}

/** Al cerrar sesión borramos la caché local para no dejar datos en dispositivos compartidos. */
export async function wipeLocalCache(): Promise<void> {
  try {
    const db = await getDb();
    const firestore = await import('firebase/firestore');
    await firestore.terminate(db);
    await firestore.clearIndexedDbPersistence(db);
  } catch {
    /* mejor esfuerzo */
  }
}
