import { Component, OnInit, effect, inject, signal, untracked } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { AlertsService } from './core/alerts.service';
import { AuthService } from './core/auth.service';
import { DataService } from './core/data.service';
import { CalcService } from './core/calc.service';
import { LayoutService } from './core/layout.service';
import { PushService } from './core/push.service';
import { SensorExpiryService } from './core/sensor-expiry.service';
import { UsersService } from './core/users.service';
import { Login } from './pages/login/login';
import { Join } from './pages/unirse/join';

/** Código de invitación si la URL es /unirse/<código>; si no, ''. */
const joinCodeOf = (url: string): string => /^\/unirse\/([A-Za-z0-9_-]{1,100})/.exec(url.split(/[?#]/)[0])?.[1] ?? '';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet, RouterLink, RouterLinkActive, Login, Join],
  templateUrl: './app.html',
})
export class App implements OnInit {
  protected readonly auth = inject(AuthService);
  protected readonly data = inject(DataService);
  protected readonly layout = inject(LayoutService);
  protected readonly users = inject(UsersService);
  protected readonly alerts = inject(AlertsService);
  protected readonly sensorExpiry = inject(SensorExpiryService);
  private readonly push = inject(PushService);
  private readonly calc = inject(CalcService);
  private readonly router = inject(Router);

  /** Pantalla de alta por invitación (pública): se muestra en lugar del acceso y de la aplicación. */
  protected readonly joinCode = signal(joinCodeOf(location.pathname));

  constructor() {
    this.router.events.subscribe((evento) => {
      if (evento instanceof NavigationEnd) this.joinCode.set(joinCodeOf(evento.urlAfterRedirects));
    });
    // En cuanto hay sesión (o modo local) cargamos configuración y alimentos.
    effect(() => {
      const estado = this.auth.status();
      if (estado === 'signedIn' || estado === 'local') {
        untracked(() => {
          void this.data.init();
          if (this.auth.isAdmin()) void this.users.load().catch(() => undefined);
        });
      }
    });
  }

  ngOnInit(): void {
    void this.auth.init();
  }

  /** Los avisos entre cuidadores se escuchan mientras haya datos cargados (y se reinician al cambiar de niño). */
  private readonly watchAlerts = effect(() => {
    const ready = this.data.ready();
    untracked(() => {
      if (ready) {
        this.alerts.start();
        void this.push.refresh();
        // aviso de caducidad del sensor: se recalcula la fecha y, si procede, se notifica una vez al día
        this.sensorExpiry.refresh();
        void this.sensorExpiry.notify();
      } else this.alerts.stop();
    });
  });

  protected endJoin(): void {
    void this.router.navigateByUrl('/registro');
  }

  protected switchUser(uid: string): void {
    this.calc.clear();
    void this.data.switchUser(uid);
  }

  protected viewingName(): string {
    return this.users.kidLabel(this.users.spaces().find((espacio) => espacio.uid === this.data.viewUid()));
  }
}
