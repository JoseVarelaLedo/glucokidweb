import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { DataService } from './data.service';
import { SensorExpiry, sensorExpiry, sensorExpiryKey, sensorExpiryText, sensorExpiryTitle } from './sensor-expiry';
import { fechaATexto } from './util';

const KEY_DISMISSED = 'glucokid:sensor-expiry-dismissed';
const KEY_NOTIFIED = 'glucokid:sensor-expiry-notified';
/** Cada cuánto se comprueba, con la app abierta, si toca un aviso nuevo. */
const CLOCK_REFRESH_MS = 30_000;

/**
 * Avisos de caducidad del sensor con la app abierta: un banner mientras corresponda (se puede cerrar; vuelve en la etapa siguiente) y,
 * si el navegador lo permite, una notificación local por cada etapa. Con la app cerrada los envía la función programada
 * `netlify/functions/sensor-expiry-notify.mjs`, si está publicada (ver PUSH.md).
 */
@Injectable({ providedIn: 'root' })
export class SensorExpiryService {
  private readonly data = inject(DataService);

  private readonly now = signal(new Date());
  private readonly dismissedKey = signal(this.read(KEY_DISMISSED));

  /** Aviso vigente (null si no hay, o si ya se cerró). */
  readonly notice = computed<{ expiry: SensorExpiry; text: string; key: string } | null>(() => {
    const expiry = sensorExpiry(this.now(), this.data.settings().sensors, this.data.settings().sensorChangeTimes);
    if (!expiry) return null;
    // «caducado» se repite cada día; el resto de avisos, una sola vez por etapa
    const repeticion = expiry.state === 'caducado' ? `|${fechaATexto(this.now())}` : '';
    const key = `${this.data.viewUid()}|${sensorExpiryKey(expiry)}${repeticion}`;
    return this.dismissedKey() === key ? null : { expiry, text: sensorExpiryText(expiry, this.now()), key };
  });

  constructor() {
    // la hora se refresca cada poco y al volver a la app (en segundo plano el móvil puede parar el temporizador)
    setInterval(() => this.refresh(), CLOCK_REFRESH_MS);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && this.refresh());
    effect(() => {
      if (this.data.ready() && this.notice()) untracked(() => void this.notify());
    });
  }

  refresh(): void {
    this.now.set(new Date());
  }

  dismiss(): void {
    const aviso = this.notice();
    if (!aviso) return;
    this.dismissedKey.set(aviso.key);
    this.write(KEY_DISMISSED, aviso.key);
  }

  /** Notificación del navegador, una vez por niño y aviso; solo si ya se concedió el permiso (se pide en Ajustes, como los demás avisos). */
  private async notify(): Promise<void> {
    const aviso = this.notice();
    // solo se notifican los cinco avisos previos; que ya ha caducado se ve únicamente en el banner
    if (aviso?.expiry.state === 'caducado') return;
    if (!aviso || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (this.read(KEY_NOTIFIED) === aviso.key) return;
    this.write(KEY_NOTIFIED, aviso.key);
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      const titulo = sensorExpiryTitle(aviso.expiry);
      // la misma etiqueta que el aviso enviado con la app cerrada (así no salen dos iguales) y distinta en cada etapa (así vuelve a sonar)
      const opciones: NotificationOptions = { body: aviso.text, tag: `sensor-expiry|${aviso.key}`, requireInteraction: true };
      if (reg) await reg.showNotification(titulo, opciones);
      else new Notification(titulo, opciones);
    } catch {
      /* algunos navegadores no permiten notificaciones desde la página */
    }
  }

  private read(clave: string): string {
    try {
      return localStorage.getItem(clave) ?? '';
    } catch {
      return '';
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
