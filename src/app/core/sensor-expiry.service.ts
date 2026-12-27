import { Injectable, computed, inject, signal } from '@angular/core';
import { DataService } from './data.service';
import { SensorExpiry, sensorExpiry, sensorExpiryText } from './sensor-expiry';
import { fechaDeHoy } from './util';

const KEY_DISMISSED = 'glucokid:sensor-expiry-dismissed';
const KEY_NOTIFIED = 'glucokid:sensor-expiry-notified';

/**
 * Aviso de caducidad del sensor: un banner mientras corresponda (se puede cerrar por ese día y estado) y, si el navegador lo permite,
 * una notificación local una vez al día al abrir la app. Funciona con la app abierta; con la app cerrada no llega (haría falta un envío
 * programado desde el servidor, que no está montado).
 */
@Injectable({ providedIn: 'root' })
export class SensorExpiryService {
  private readonly data = inject(DataService);

  private readonly today = signal(fechaDeHoy());
  private readonly dismissedKey = signal(this.read(KEY_DISMISSED));

  /** Aviso vigente (null si no hay, o si se cerró hoy). */
  readonly notice = computed<{ expiry: SensorExpiry; text: string; key: string } | null>(() => {
    const expiry = sensorExpiry(this.today(), this.data.settings().sensors);
    if (!expiry) return null;
    const key = `${this.data.viewUid()}|${this.today()}|${expiry.state}`;
    return this.dismissedKey() === key ? null : { expiry, text: sensorExpiryText(expiry), key };
  });

  constructor() {
    // la fecha se refresca al volver a la app (por si estuvo abierta de un día para otro)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && this.refresh());
  }

  refresh(): void {
    this.today.set(fechaDeHoy());
  }

  dismiss(): void {
    const aviso = this.notice();
    if (!aviso) return;
    this.dismissedKey.set(aviso.key);
    this.write(KEY_DISMISSED, aviso.key);
  }

  /** Notificación del navegador, una vez al día por niño y estado; solo si ya se concedió el permiso (se pide en Ajustes, como los demás avisos). */
  async notify(): Promise<void> {
    const aviso = this.notice();
    if (!aviso || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    if (this.read(KEY_NOTIFIED) === aviso.key) return;
    this.write(KEY_NOTIFIED, aviso.key);
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      const titulo = aviso.expiry.state === 'caducado' ? 'Sensor caducado' : 'Caduca el sensor';
      if (reg) await reg.showNotification(titulo, { body: aviso.text, tag: 'sensor-expiry' });
      else new Notification(titulo, { body: aviso.text, tag: 'sensor-expiry' });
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
