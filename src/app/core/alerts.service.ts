import { Injectable, inject, signal } from '@angular/core';
import { AuthService } from './auth.service';
import { DataService } from './data.service';
import { classify } from './glucose';
import { AlertItem, DayRecord, Reading } from './models';
import { horaAMinutos } from './predict';
import { PushService } from './push.service';
import { nowTime, fechaDeHoy } from './util';

const KEY_DISMISSED = 'glucokid:alerts-dismissed';
const KEY_SOUND = 'glucokid:alerts-sound';
const RECENT_MS = 6 * 3600 * 1000; // avisos de las últimas 6 h
const FRESH_READING_MIN = 180; // solo se avisa de lecturas de las últimas 3 h

/**
 * Avisos entre personas que comparten un niño. Cuando alguien guarda una lectura de hipoglucemia
 * (< 70) o de hiperglucemia (> 350), se escribe un aviso en Firestore; los demás dispositivos con
 * la app abierta lo reciben al instante (banner, sonido, vibración y notificación del navegador).
 *
 * Con la app cerrada, el aviso llega por notificación push (PushService + función de Netlify, ver PUSH.md) si está configurada.
 */
@Injectable({ providedIn: 'root' })
export class AlertsService {
  private readonly data = inject(DataService);
  private readonly auth = inject(AuthService);
  private readonly push = inject(PushService);

  readonly list = signal<AlertItem[]>([]);
  readonly sound = signal<boolean>(this.read(KEY_SOUND, '1') === '1');
  readonly permission = signal<NotificationPermission | 'unsupported'>(
    typeof Notification === 'undefined' ? 'unsupported' : Notification.permission,
  );

  private unwatch?: () => void;
  private startedAt = 0;
  private readonly seen = new Set<string>();
  private readonly known = new Map<string, Set<string>>(); // día → lecturas fuera de rango ya conocidas
  private audio?: AudioContext;

  /** Empieza a escuchar los avisos del niño actual (se llama cuando los datos están listos). */
  start(): void {
    this.stop();
    this.startedAt = Date.now();
    this.unwatch = this.data.watchAlerts(Date.now() - RECENT_MS, (items) => this.onAlerts(items));
  }

  stop(): void {
    this.unwatch?.();
    this.unwatch = undefined;
    this.list.set([]);
    this.seen.clear();
    this.known.clear();
  }

  /* ------------------------- recepción ------------------------- */

  private onAlerts(items: AlertItem[]): void {
    const dismissed = this.dismissedIds();
    const mine = this.auth.uid();
    const fresh: AlertItem[] = [];
    for (const aviso of items) {
      if (aviso.byUid === mine || this.seen.has(aviso.id) || dismissed.has(aviso.id)) continue;
      this.seen.add(aviso.id);
      fresh.push(aviso);
    }
    if (!fresh.length) return;
    this.list.update((avisosActuales) => [...fresh, ...avisosActuales].sort((primero, segundo) => segundo.at - primero.at));
    // Solo suena/vibra para avisos creados DESPUÉS de abrir la app; los anteriores solo aparecen en el banner
    const live = fresh.filter((aviso) => aviso.at >= this.startedAt - 5000);
    if (live.length) void this.notify(live[0], live.length);
  }

  dismiss(id: string): void {
    this.list.update((avisosActuales) => avisosActuales.filter((aviso) => aviso.id !== id));
    const descartados = this.dismissedIds();
    descartados.add(id);
    this.write(KEY_DISMISSED, JSON.stringify([...descartados].slice(-200)));
  }

  dismissAll(): void {
    for (const aviso of [...this.list()]) this.dismiss(aviso.id);
  }

  text(aviso: AlertItem): string {
    const what = aviso.kind === 'hipo' ? 'hipoglucemia' : 'hiperglucemia';
    return `${aviso.byName} ha registrado ${aviso.value} mg/dL (${what}) a las ${aviso.time}.`;
  }

  /* ------------------------- aviso local ------------------------- */

  private async notify(aviso: AlertItem, count: number): Promise<void> {
    const body = count > 1 ? `${count} avisos nuevos. ${this.text(aviso)}` : this.text(aviso);
    try {
      navigator.vibrate?.([300, 120, 300, 120, 500]);
    } catch {
      /* sin vibración */
    }
    if (this.sound()) this.beep(aviso.kind === 'hipo');
    if (this.permission() === 'granted') {
      try {
        const registroServiceWorker = await navigator.serviceWorker?.getRegistration();
        const nombreNino = this.auth.children().length > 1 ? this.auth.childName(this.data.viewUid() || this.auth.dataUid()) : '';
        const title = (aviso.kind === 'hipo' ? '⚠ Hipoglucemia' : '⚠ Hiperglucemia') + (nombreNino ? ` de ${nombreNino}` : ' registrada');
        if (registroServiceWorker) await registroServiceWorker.showNotification(title, { body, tag: aviso.id, requireInteraction: true });
        else new Notification(title, { body, tag: aviso.id });
      } catch {
        /* algunos navegadores no permiten notificaciones desde la página */
      }
    }
  }

  private beep(urgent: boolean): void {
    try {
      this.audio ??= new AudioContext();
      const contextoAudio = this.audio;
      const tones = urgent ? [880, 660, 880, 660] : [660, 880];
      tones.forEach((frecuencia, indiceTono) => {
        const oscilador = contextoAudio.createOscillator();
        const ganancia = contextoAudio.createGain();
        oscilador.frequency.value = frecuencia;
        oscilador.type = 'sine';
        ganancia.gain.setValueAtTime(0.0001, contextoAudio.currentTime + indiceTono * 0.22);
        ganancia.gain.exponentialRampToValueAtTime(0.35, contextoAudio.currentTime + indiceTono * 0.22 + 0.02);
        ganancia.gain.exponentialRampToValueAtTime(0.0001, contextoAudio.currentTime + indiceTono * 0.22 + 0.2);
        oscilador.connect(ganancia).connect(contextoAudio.destination);
        oscilador.start(contextoAudio.currentTime + indiceTono * 0.22);
        oscilador.stop(contextoAudio.currentTime + indiceTono * 0.22 + 0.21);
      });
    } catch {
      /* el navegador bloquea el audio hasta que haya una interacción */
    }
  }

  setSound(activado: boolean): void {
    this.sound.set(activado);
    this.write(KEY_SOUND, activado ? '1' : '0');
    if (activado) this.beep(false); // vista previa (además desbloquea el audio del navegador)
  }

  /** Pide permiso para notificaciones del navegador y registra el service worker mínimo. */
  async enableNotifications(): Promise<void> {
    if (typeof Notification === 'undefined') {
      this.permission.set('unsupported');
      return;
    }
    try {
      if ('serviceWorker' in navigator) await navigator.serviceWorker.register('sw.js');
    } catch {
      /* sin service worker se usará new Notification() donde esté permitido */
    }
    this.permission.set(await Notification.requestPermission());
  }

  /* ------------------------- emisión ------------------------- */

  private readings(day: DayRecord): Array<{ key: string; r: Reading }> {
    const out: Array<{ key: string; r: Reading }> = [];
    for (const comida of day.meals) {
      out.push({ key: `b:${comida.injectionId}`, r: comida.before }, { key: `a:${comida.injectionId}`, r: comida.after });
    }
    for (const medicionExtra of day.extras) out.push({ key: `x:${medicionExtra.id}`, r: medicionExtra });
    for (const actividad of day.activities) {
      out.push({ key: `ab:${actividad.id}`, r: { ...actividad.before, time: actividad.start } }, { key: `aa:${actividad.id}`, r: { ...actividad.after, time: actividad.end } });
    }
    return out;
  }

  private flagged(day: DayRecord): Array<{ id: string; kind: 'hipo' | 'hiper'; r: Reading }> {
    const out: Array<{ id: string; kind: 'hipo' | 'hiper'; r: Reading }> = [];
    for (const { key, r: lectura } of this.readings(day)) {
      if (lectura.value === null || lectura.value === undefined) continue;
      const clasificacion = classify(lectura.value, lectura.arrow);
      if (clasificacion?.cls === 'hipo' || clasificacion?.cls === 'hiper') out.push({ id: `${key}:${lectura.value}`, kind: clasificacion.cls, r: lectura });
    }
    return out;
  }

  /** Marca como "ya conocidas" las lecturas fuera de rango que ya tiene el día (al cargarlo o recibir cambios de otro). */
  baseline(day: DayRecord): void {
    const conocidas = this.known.get(day.date) ?? new Set<string>();
    for (const marcada of this.flagged(day)) conocidas.add(marcada.id);
    this.known.set(day.date, conocidas);
  }

  /** Tras guardar: avisa de lecturas NUEVAS en hipo/hiper (solo de hoy y de las últimas 3 horas). */
  async check(day: DayRecord): Promise<void> {
    const conocidas = this.known.get(day.date) ?? new Set<string>();
    this.known.set(day.date, conocidas);
    const ahora = horaAMinutos(nowTime());
    for (const marcada of this.flagged(day)) {
      if (conocidas.has(marcada.id)) continue;
      conocidas.add(marcada.id);
      const minutoLectura = horaAMinutos(marcada.r.time);
      if (day.date !== fechaDeHoy() || minutoLectura === null || ahora === null || ahora - minutoLectura > FRESH_READING_MIN || minutoLectura - ahora > 15) continue;
      const alert: AlertItem = {
        id: `${day.date}_${marcada.id}`.replace(/[^A-Za-z0-9_:.-]/g, '-'),
        kind: marcada.kind,
        value: marcada.r.value as number,
        arrow: marcada.r.arrow,
        time: marcada.r.time,
        date: day.date,
        byUid: this.auth.uid(),
        byName: this.auth.name(),
        at: Date.now(),
      };
      try {
        await this.data.pushAlert(alert);
        // Aviso push a los móviles de los demás cuidadores (también con la app cerrada), si está configurado
        void this.push.notifyOthers(this.data.viewUid() || this.auth.dataUid(), alert);
      } catch {
        /* sin conexión: el aviso no se podrá enviar; el registro sí queda guardado */
      }
    }
  }

  /* ------------------------- utilidades ------------------------- */

  private dismissedIds(): Set<string> {
    try {
      return new Set<string>(JSON.parse(this.read(KEY_DISMISSED, '[]')));
    } catch {
      return new Set();
    }
  }
  private read(clave: string, valorPorDefecto: string): string {
    try {
      return localStorage.getItem(clave) ?? valorPorDefecto;
    } catch {
      return valorPorDefecto;
    }
  }
  private write(clave: string, valor: string): void {
    try {
      localStorage.setItem(clave, valor);
    } catch {
      /* sin almacenamiento */
    }
  }
}
