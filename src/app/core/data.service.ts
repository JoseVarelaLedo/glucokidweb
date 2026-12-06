import { Injectable, computed, inject, signal } from '@angular/core';
import { AuthService } from './auth.service';
import { mergeSeries } from './libre-import';
import { makeDefaultFoods, makeDefaultSettings, migrateSettings, newDay, normalizeExtras, syncDay } from './defaults';
import { firebaseEnabled } from './firebase.config';
import { DayRecord, DocItem, Food, FoodEntry, Settings } from './models';
import { FirestoreStore, LocalStore, Store, WriteResult } from './stores';
import { formatearNumero, fechaDeHoy, uid } from './util';

export type SaveState = 'idle' | 'saving' | 'saved' | 'queued' | 'error';

@Injectable({ providedIn: 'root' })
export class DataService {
  private readonly auth = inject(AuthService);
  /** Usuario cuyos datos se muestran (el propio, o cualquiera si eres administrador). */
  readonly viewUid = signal('');
  readonly viewingOther = computed(() => this.auth.isAdmin() && this.viewUid() !== '' && this.viewUid() !== this.auth.dataUid());
  readonly settings = signal<Settings>(makeDefaultSettings());
  readonly foods = signal<Food[]>(makeDefaultFoods());
  readonly ready = signal(false);
  readonly initError = signal('');
  readonly saveState = signal<SaveState>('idle');

  private store!: Store;
  private initializing?: Promise<void>;

  init(): Promise<void> {
    this.initializing ??= this.doInit();
    return this.initializing;
  }

  /** Cambia a los datos de otro niño: cualquiera si eres administrador, o uno de los tuyos (la seguridad real la imponen las reglas de Firestore). */
  switchUser(uid: string): Promise<void> {
    // Los administradores pueden ver a cualquiera; el resto, solo a los niños de su cuenta.
    if (!this.auth.isAdmin() && !this.auth.children().includes(uid)) return Promise.resolve();
    if (!this.auth.isAdmin()) this.auth.setChild(uid);
    this.ready.set(false);
    this.viewUid.set(uid);
    this.initializing = undefined;
    return this.init();
  }

  retry(): Promise<void> {
    this.initializing = undefined;
    return this.init();
  }

  private async doInit(): Promise<void> {
    this.initError.set('');
    try {
      this.store = firebaseEnabled ? new FirestoreStore() : new LocalStore();
      await this.store.init();
      if (!this.viewUid()) this.viewUid.set(this.auth.dataUid());
      this.store.setUser(this.viewUid());

      const [settings, foods] = await Promise.all([this.store.loadSettings(), this.store.loadFoods()]);
      const ajustesIniciales = settings ?? makeDefaultSettings();
      const migrated = settings ? migrateSettings(ajustesIniciales) : false;
      this.settings.set(ajustesIniciales);
      this.foods.set(foods ?? makeDefaultFoods());
      // Primera vez (o ajustes antiguos migrados): dejamos escritos los valores para que todos los dispositivos compartan los mismos.
      if (!settings || migrated) void this.saveSettings(this.settings());
      if (!foods) void this.saveFoods(this.foods());
      this.ready.set(true);
    } catch (error) {
      this.initializing = undefined;
      this.initError.set(
        'No se han podido cargar los datos. Comprueba la conexión y vuelve a intentarlo. ' +
          (error instanceof Error ? `(${error.message})` : ''),
      );
    }
  }

  /* ---------------- días ---------------- */

  async getDay(date: string): Promise<DayRecord> {
    const stored = await this.store.loadDay(date);
    const day = stored ?? newDay(date, this.settings());
    // Defensa ante documentos antiguos o incompletos
    day.meals ??= [];
    day.extras ??= [];
    day.activities ??= [];
    normalizeExtras(day);
    return syncDay(day, this.settings(), fechaDeHoy());
  }

  /** Rango de días ya guardados (sin crear los vacíos). */
  getRange(from: string, to: string): Promise<DayRecord[]> {
    return this.store.loadRange(from, to);
  }

  /**
   * Guarda las series continuas del sensor (una por día) sin tocar nada más del día. Solo escribe los días en los que hay algo nuevo,
   * así que repetir la importación del mismo archivo no cambia nada.
   */
  async importSensor(series: Map<string, number[]>): Promise<{ days: number; added: number; changed: number }> {
    const out = { days: 0, added: 0, changed: 0 };
    for (const [date, incoming] of series) {
      const day = await this.getDay(date);
      const fusion = mergeSeries(day.sensor, incoming);
      if (!fusion.added && !fusion.changed) continue;
      day.sensor = fusion.merged;
      await this.saveDay(day);
      out.days++;
      out.added += fusion.added;
      out.changed += fusion.changed;
    }
    return out;
  }

  /** Cambios en directo del día que edita otro cuidador. */
  watchDay(date: string, alCambiar: (dia: DayRecord) => void): () => void {
    return this.store.watchDay(date, (dia) => {
      delete (dia as unknown as Record<string, unknown>)['updatedAt'];
      dia.meals ??= [];
      dia.extras ??= [];
      dia.activities ??= [];
      normalizeExtras(dia);
      alCambiar(syncDay(dia, this.settings(), fechaDeHoy()));
    });
  }

  /* ---------------- documentación ---------------- */

  loadDocs(): Promise<DocItem[]> {
    return this.store.loadDocs();
  }
  loadDoc(slug: string): Promise<DocItem | null> {
    return this.store.loadDoc(slug);
  }
  saveDoc(documento: DocItem): Promise<unknown> {
    return this.track(this.store.saveDoc(documento));
  }
  deleteDoc(slug: string): Promise<void> {
    return this.store.deleteDoc(slug);
  }

  /* ---------------- avisos ---------------- */

  pushAlert(aviso: import('./models').AlertItem): Promise<void> {
    return this.store.pushAlert(aviso);
  }
  watchAlerts(sinceMs: number, alCambiar: (avisos: import('./models').AlertItem[]) => void): () => void {
    return this.store.watchAlerts(sinceMs, alCambiar);
  }

  /** Copia de seguridad completa del espacio de datos actual (todo lo que ve esta cuenta). */
  async exportAll(): Promise<Blob> {
    const [days, docs] = await Promise.all([this.store.loadRange('0000-01-01', '9999-12-31'), this.store.loadDocs()]);
    const payload = {
      app: 'glucokid',
      exportedAt: new Date().toISOString(),
      dataUid: this.viewUid(),
      settings: this.settings(),
      foods: this.foods(),
      days: days.sort((primero, segundo) => primero.date.localeCompare(segundo.date)),
      docs,
    };
    return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  }

  saveDay(dia: DayRecord): Promise<WriteResult> {
    return this.track(this.store.saveDay(dia));
  }

  getMonth(anioMes: string): Promise<DayRecord[]> {
    return this.store.loadRange(`${anioMes}-01`, `${anioMes}-31`);
  }

  /** Pasa el resultado de la calculadora al registro de un día: unidades y alimentos. */
  async applyCalculation(
    date: string,
    injectionId: string,
    units: number,
    items: Array<{ name: string; quantity: string; rations?: number | null }>,
  ): Promise<boolean> {
    const day = await this.getDay(date);
    const meal = day.meals.find((comida) => comida.injectionId === injectionId);
    if (!meal) return false;
    meal.before.units = units;
    const entries: FoodEntry[] = items.map((alimento) => ({ id: uid(), name: alimento.name, quantity: alimento.quantity, rations: alimento.rations ?? null }));
    meal.items.push(...entries);
    await this.saveDay(day);
    return true;
  }

  /* ---------------- configuración y alimentos ---------------- */

  saveSettings(ajustes: Settings): Promise<WriteResult> {
    return this.track(this.store.saveSettings(ajustes));
  }

  saveFoods(alimentos: Food[]): Promise<WriteResult> {
    return this.track(this.store.saveFoods(alimentos));
  }

  /* ---------------- estado de guardado ---------------- */

  private async track(escritura: Promise<WriteResult>): Promise<WriteResult> {
    this.saveState.set('saving');
    try {
      const resultado = await escritura;
      this.saveState.set(resultado);
      return resultado;
    } catch (error) {
      this.saveState.set('error');
      throw error;
    }
  }

  saveLabel(): string {
    switch (this.saveState()) {
      case 'saving':
        return 'Guardando…';
      case 'saved':
        return 'Guardado';
      case 'queued':
        return 'Guardado en el dispositivo (se sincronizará)';
      case 'error':
        return 'Error al guardar';
      default:
        return '';
    }
  }

  /** Utilidad de formato compartida por varias pantallas. */
  formatearNumero(valor: number | null | undefined, max = 2): string {
    return formatearNumero(valor, max);
  }
}
