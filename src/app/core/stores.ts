import type { Firestore } from 'firebase/firestore';
import { getDb } from './firebase-app';
import { AlertItem, DayRecord, DocItem, Food, Settings } from './models';

export type WriteResult = 'saved' | 'queued';

export interface Store {
  init(): Promise<void>;
  /** Propietario de los datos con los que se trabaja (cada usuario tiene los suyos). */
  setUser(uid: string): void;
  loadSettings(): Promise<Settings | null>;
  saveSettings(ajustes: Settings): Promise<WriteResult>;
  loadFoods(): Promise<Food[] | null>;
  saveFoods(alimentos: Food[]): Promise<WriteResult>;
  loadDay(date: string): Promise<DayRecord | null>;
  saveDay(dia: DayRecord): Promise<WriteResult>;
  loadRange(from: string, to: string): Promise<DayRecord[]>;
  /** Cambios en directo de un día (cuando otro cuidador lo edita). Devuelve la función para dejar de escuchar. */
  watchDay(date: string, alRecibir: (diaRecibido: DayRecord) => void): () => void;
  loadDocs(): Promise<DocItem[]>;
  loadDoc(slug: string): Promise<DocItem | null>;
  saveDoc(documento: DocItem): Promise<WriteResult>;
  deleteDoc(slug: string): Promise<void>;
  pushAlert(aviso: AlertItem): Promise<void>;
  /** Avisos nuevos desde `sinceMs`. */
  watchAlerts(sinceMs: number, alRecibirAvisos: (avisos: AlertItem[]) => void): () => void;
}

/* ------------------------------------------------------------------ */
/* Modo local: localStorage del navegador                              */
/* ------------------------------------------------------------------ */

const PREFIJO_CLAVE_LOCAL = 'glucokid:';

export class LocalStore implements Store {
  async init(): Promise<void> {}
  setUser(): void {}

  private read<T>(key: string): T | null {
    try {
      const contenido = localStorage.getItem(PREFIJO_CLAVE_LOCAL + key);
      return contenido ? (JSON.parse(contenido) as T) : null;
    } catch {
      return null;
    }
  }

  private write(key: string, value: unknown): void {
    localStorage.setItem(PREFIJO_CLAVE_LOCAL + key, JSON.stringify(value));
  }

  async loadSettings(): Promise<Settings | null> {
    return this.read<Settings>('settings');
  }
  async saveSettings(ajustes: Settings): Promise<WriteResult> {
    this.write('settings', ajustes);
    return 'saved';
  }
  async loadFoods(): Promise<Food[] | null> {
    return this.read<Food[]>('foods');
  }
  async saveFoods(alimentos: Food[]): Promise<WriteResult> {
    this.write('foods', alimentos);
    return 'saved';
  }
  async loadDay(date: string): Promise<DayRecord | null> {
    return this.read<DayRecord>('day:' + date);
  }
  async saveDay(dia: DayRecord): Promise<WriteResult> {
    // Una copia en pantalla sin la serie del sensor (cargada antes de importar) no debe borrarla.
    if (dia.sensor === undefined) {
      const old = this.read<DayRecord>('day:' + dia.date);
      if (old?.sensor) dia = { ...dia, sensor: old.sensor };
    }
    this.write('day:' + dia.date, dia);
    return 'saved';
  }
  async loadRange(from: string, to: string): Promise<DayRecord[]> {
    const out: DayRecord[] = [];
    const prefix = PREFIJO_CLAVE_LOCAL + 'day:';
    for (let indice = 0; indice < localStorage.length; indice++) {
      const clave = localStorage.key(indice);
      if (!clave || !clave.startsWith(prefix)) continue;
      const date = clave.slice(prefix.length);
      if (date >= from && date <= to) {
        const dia = this.read<DayRecord>('day:' + date);
        if (dia) out.push(dia);
      }
    }
    return out;
  }

  watchDay(): () => void {
    return () => undefined;
  }
  async loadDocs(): Promise<DocItem[]> {
    return this.read<DocItem[]>('docs') ?? [];
  }
  async loadDoc(slug: string): Promise<DocItem | null> {
    return (await this.loadDocs()).find((documento) => documento.slug === slug) ?? null;
  }
  async saveDoc(documento: DocItem): Promise<WriteResult> {
    const all = (await this.loadDocs()).filter((documentoExistente) => documentoExistente.slug !== documento.slug);
    all.push(documento);
    this.write('docs', all);
    return 'saved';
  }
  async deleteDoc(slug: string): Promise<void> {
    this.write('docs', (await this.loadDocs()).filter((documento) => documento.slug !== slug));
  }
  async pushAlert(): Promise<void> {}
  watchAlerts(): () => void {
    return () => undefined;
  }
}

/* ------------------------------------------------------------------ */
/* Modo nube: Cloud Firestore con caché offline. Todo cuelga del usuario: */
/*   users/{uid}                       → perfil (rol, nombre, activo)     */
/*   users/{uid}/days/{YYYY-MM-DD}     → un documento por día             */
/*   users/{uid}/config/settings       → pauta y ratio                    */
/*   users/{uid}/config/foods          → catálogo { items: [...] }        */
/*   users/{uid}/docs/{slug}           → documentación en Markdown        */
/*   users/{uid}/alerts/{id}           → avisos entre cuidadores          */
/* ------------------------------------------------------------------ */

export class FirestoreStore implements Store {
  private firestore!: typeof import('firebase/firestore');
  private db!: Firestore;
  private uid = '';

  async init(): Promise<void> {
    this.db = await getDb();
    this.firestore = await import('firebase/firestore');
  }

  setUser(uid: string): void {
    this.uid = uid;
  }

  private ref(...path: string[]) {
    if (!this.uid) throw new Error('Sin usuario seleccionado');
    return this.firestore.doc(this.db, 'users', this.uid, ...(path as [string, ...string[]]));
  }

  /**
   * Con la caché offline, setDoc no se resuelve hasta que el servidor confirma.
   * Si tarda más de 4 s damos el cambio por "en cola": ya está en el dispositivo
   * y se sincroniza solo al volver la conexión.
   */
  private async commit(escritura: Promise<void>): Promise<WriteResult> {
    return Promise.race([
      escritura.then((): WriteResult => 'saved'),
      new Promise<WriteResult>((resolve) => setTimeout(() => resolve('queued'), 4000)),
    ]);
  }

  async loadSettings(): Promise<Settings | null> {
    const instantanea = await this.firestore.getDoc(this.ref('config', 'settings'));
    return instantanea.exists() ? (instantanea.data() as Settings) : null;
  }
  async saveSettings(ajustes: Settings): Promise<WriteResult> {
    return this.commit(this.firestore.setDoc(this.ref('config', 'settings'), ajustes));
  }

  async loadFoods(): Promise<Food[] | null> {
    const instantanea = await this.firestore.getDoc(this.ref('config', 'foods'));
    return instantanea.exists() ? ((instantanea.data() as { items: Food[] }).items ?? null) : null;
  }
  async saveFoods(items: Food[]): Promise<WriteResult> {
    return this.commit(this.firestore.setDoc(this.ref('config', 'foods'), { items }));
  }

  async loadDay(date: string): Promise<DayRecord | null> {
    const instantanea = await this.firestore.getDoc(this.ref('days', date));
    return instantanea.exists() ? (instantanea.data() as DayRecord) : null;
  }
  async saveDay(dia: DayRecord): Promise<WriteResult> {
    return this.commit(this.firestore.setDoc(this.ref('days', dia.date), { ...dia, updatedAt: Date.now() }, { merge: true }));
  }

  async loadRange(from: string, to: string): Promise<DayRecord[]> {
    const { collection, query, where, documentId, getDocs } = this.firestore;
    const consulta = query(
      collection(this.db, 'users', this.uid, 'days'),
      where(documentId(), '>=', from),
      where(documentId(), '<=', to),
    );
    const instantanea = await getDocs(consulta);
    return instantanea.docs.map((documento) => documento.data() as DayRecord);
  }

  watchDay(date: string, alRecibir: (dia: DayRecord) => void): () => void {
    return this.firestore.onSnapshot(this.ref('days', date), (instantanea) => {
      // Ignoramos el "eco" de nuestras propias escrituras pendientes
      if (instantanea.metadata.hasPendingWrites || !instantanea.exists()) return;
      alRecibir(instantanea.data() as DayRecord);
    });
  }

  async loadDocs(): Promise<DocItem[]> {
    const instantanea = await this.firestore.getDocs(this.firestore.collection(this.db, 'users', this.uid, 'docs'));
    return instantanea.docs.map((documento) => documento.data() as DocItem).sort((primero, segundo) => primero.title.localeCompare(segundo.title, 'es'));
  }
  async loadDoc(slug: string): Promise<DocItem | null> {
    const instantanea = await this.firestore.getDoc(this.ref('docs', slug));
    return instantanea.exists() ? (instantanea.data() as DocItem) : null;
  }
  async saveDoc(documento: DocItem): Promise<WriteResult> {
    return this.commit(this.firestore.setDoc(this.ref('docs', documento.slug), documento));
  }
  async deleteDoc(slug: string): Promise<void> {
    await this.firestore.deleteDoc(this.ref('docs', slug));
  }

  async pushAlert(aviso: AlertItem): Promise<void> {
    // id determinista: si dos dispositivos detectan la misma lectura, solo queda un aviso
    await this.firestore.setDoc(this.ref('alerts', aviso.id), aviso);
  }
  watchAlerts(sinceMs: number, alRecibir: (avisos: AlertItem[]) => void): () => void {
    const { collection, query, where, onSnapshot } = this.firestore;
    const consulta = query(collection(this.db, 'users', this.uid, 'alerts'), where('at', '>=', sinceMs));
    return onSnapshot(consulta, (instantanea) => {
      const added = instantanea.docChanges().filter((cambio) => cambio.type === 'added').map((cambio) => cambio.doc.data() as AlertItem);
      if (added.length) alRecibir(added);
    });
  }
}
