import { Component, OnInit, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { AuthService } from '../../core/auth.service';
import { CalcService } from '../../core/calc.service';
import { DataService } from '../../core/data.service';
import { Role, UserProfile } from '../../core/models';
import { childrenOf, isCaregiver } from '../../core/children';
import { InviteItem } from '../../core/models';
import { InvitesService } from '../../core/invites.service';
import { UsersService } from '../../core/users.service';

@Component({
  selector: 'app-usuarios',
  imports: [FormsModule],
  templateUrl: './usuarios.html',
})
export class Usuarios implements OnInit {
  protected readonly users = inject(UsersService);
  protected readonly auth = inject(AuthService);
  protected readonly invites = inject(InvitesService);
  private readonly data = inject(DataService);
  private readonly calc = inject(CalcService);
  private readonly router = inject(Router);

  protected name = '';
  protected email = '';
  protected password = '';
  protected role: Role = 'user';
  /** '' = cuenta con datos propios (un niño nuevo); si no, uid del niño con el que comparte. */
  protected shareWith = '';
  /** Nombre del niño (solo si la cuenta es un niño nuevo). */
  protected kidName = '';
  /** Invitaciones */
  protected invSpace = '';
  protected invLabel = '';
  protected invDays = 7;
  protected readonly invBusy = signal(false);
  protected readonly invMsg = signal('');
  protected readonly invErr = signal('');
  protected readonly justCreated = signal<InviteItem | null>(null);
  protected readonly canShare = typeof navigator !== 'undefined' && 'share' in navigator;
  protected readonly busy = signal(false);
  protected readonly mensaje = signal('');
  protected readonly mensajeError = signal('');

  ngOnInit(): void {
    void this.users
      .load()
      .then(() => {
        if (!this.invSpace) this.invSpace = this.data.viewUid() || this.users.spaces()[0]?.uid || '';
      })
      .catch((error) => this.mensajeError.set(this.auth.explainCode(error)));
    void this.invites.load().catch(() => undefined);
  }

  protected link(invitacion: InviteItem): string {
    return this.invites.link(invitacion.code);
  }

  protected expired(invitacion: InviteItem): boolean {
    return invitacion.expiresAt <= Date.now();
  }

  protected when(milisegundos: number): string {
    return new Date(milisegundos).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' });
  }

  protected inviteText(invitacion: InviteItem): string {
    return `Te invito a GlucoKid para compartir los datos de ${invitacion.spaceName}. Crea tu cuenta aquí (el enlace es de un solo uso y caduca el ${this.when(invitacion.expiresAt)}): ${this.link(invitacion)}`;
  }

  protected whatsapp(invitacion: InviteItem): string {
    return 'https://wa.me/?text=' + encodeURIComponent(this.inviteText(invitacion));
  }

  protected async createInvite(): Promise<void> {
    this.invMsg.set('');
    this.invErr.set('');
    const space = this.users.spaces().find((espacio) => espacio.uid === this.invSpace);
    if (!space) {
      this.invErr.set('Elige el niño cuyos datos se compartirán.');
      return;
    }
    this.invBusy.set(true);
    try {
      this.justCreated.set(await this.invites.create(space, this.invLabel, this.invDays));
      this.invLabel = '';
    } catch (error) {
      this.invErr.set(this.auth.explainCode(error));
    } finally {
      this.invBusy.set(false);
    }
  }

  protected async copy(invitacion: InviteItem): Promise<void> {
    this.invMsg.set('');
    this.invErr.set('');
    try {
      await navigator.clipboard.writeText(this.link(invitacion));
      this.invMsg.set('Enlace copiado.');
    } catch {
      this.invErr.set('No se ha podido copiar automáticamente: selecciona el enlace y cópialo a mano.');
    }
  }

  protected async share(invitacion: InviteItem): Promise<void> {
    try {
      await navigator.share({ title: 'Invitación a GlucoKid', text: this.inviteText(invitacion) });
    } catch {
      /* cancelado por el usuario */
    }
  }

  protected async revoke(invitacion: InviteItem): Promise<void> {
    this.invErr.set('');
    if (!confirm('¿Anular esta invitación? El enlace dejará de funcionar.')) return;
    try {
      await this.invites.revoke(invitacion.code);
      if (this.justCreated()?.code === invitacion.code) this.justCreated.set(null);
    } catch (error) {
      this.invErr.set(this.auth.explainCode(error));
    }
  }

  protected spaceName(uid: string | undefined): string {
    return this.users.kidLabel(this.users.list().find((usuario) => usuario.uid === uid));
  }

  /** Cuentas de cuidadores que usan los datos de esta (no puede pasar a cuidar de otros niños si otras dependen de ella). */
  protected dependents(usuario: UserProfile): number {
    return this.users.caregiversOf(usuario.uid).length;
  }

  protected readonly isCaregiver = isCaregiver;

  protected hasKid(usuario: UserProfile, uidNino: string): boolean {
    return isCaregiver(usuario) && childrenOf(usuario).includes(uidNino);
  }

  /** Nombres de los niños de una cuenta cuidadora, para la etiqueta. */
  protected kidNames(usuario: UserProfile): string {
    return childrenOf(usuario).map((uidNino) => this.spaceName(uidNino)).join(', ');
  }

  /** Marca o desmarca un niño. Sin ninguno marcado, la cuenta vuelve a ser un niño con datos propios. */
  protected async toggleKid(usuario: UserProfile, uidNino: string, marcado: boolean): Promise<void> {
    const actuales = isCaregiver(usuario) ? childrenOf(usuario) : [];
    const next = marcado ? [...new Set([...actuales, uidNino])] : actuales.filter((uidExistente) => uidExistente !== uidNino);
    await this.update(usuario, { dataUid: next[0] ?? '', dataUids: next });
  }

  protected otherSpaces(usuario: UserProfile): UserProfile[] {
    return this.users.spaces().filter((espacio) => espacio.uid !== usuario.uid);
  }

  protected async create(): Promise<void> {
    this.mensaje.set('');
    this.mensajeError.set('');
    if (!this.email.trim() || this.password.length < 6) {
      this.mensajeError.set('Indica un correo y una contraseña de al menos 6 caracteres.');
      return;
    }
    this.busy.set(true);
    try {
      await this.users.create(this.name, this.email, this.password, this.role, this.shareWith, this.kidName);
      this.mensaje.set(
        `Cuenta creada para ${this.email.trim()}. Comparte la contraseña inicial de forma segura; puede cambiarla con «Restablecer contraseña».`,
      );
      this.name = this.email = this.password = '';
      this.role = 'user';
      this.shareWith = '';
      this.kidName = '';
    } catch (error) {
      this.mensajeError.set(this.auth.explainCode(error));
    } finally {
      this.busy.set(false);
    }
  }

  protected async rename(usuario: UserProfile, value: string): Promise<void> {
    const name = value.trim();
    if (name && name !== usuario.name) await this.update(usuario, { name });
  }

  protected async update(usuario: UserProfile, patch: Partial<UserProfile>): Promise<void> {
    this.mensajeError.set('');
    try {
      await this.users.save({ ...usuario, ...patch });
      await this.users.load();
    } catch (error) {
      this.mensajeError.set(this.auth.explainCode(error));
    }
  }

  protected async reset(usuario: UserProfile): Promise<void> {
    this.mensajeError.set('');
    this.mensaje.set('');
    try {
      await this.auth.sendReset(usuario.email);
      this.mensaje.set(`Se ha enviado un correo para restablecer la contraseña a ${usuario.email}.`);
    } catch (error) {
      this.mensajeError.set(this.auth.explainCode(error));
    }
  }

  protected async view(usuario: UserProfile): Promise<void> {
    this.calc.clear();
    await this.router.navigateByUrl('/registro');
    await this.data.switchUser(usuario.dataUid || usuario.uid);
  }
}
