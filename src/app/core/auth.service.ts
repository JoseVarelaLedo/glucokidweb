import { Injectable, computed, signal } from '@angular/core';
import type { Auth } from 'firebase/auth';
import { getDb, getFirebaseApp, wipeLocalCache } from './firebase-app';
import { firebaseEnabled } from './firebase.config';
import { childrenOf } from './children';
import { InviteItem, UserProfile } from './models';

export type AuthStatus = 'loading' | 'signedOut' | 'signedIn' | 'noAccess' | 'local';

@Injectable({ providedIn: 'root' })
export class AuthService {
  readonly status = signal<AuthStatus>('loading');
  readonly email = signal('');
  readonly profile = signal<UserProfile | null>(null);
  readonly error = signal('');
  readonly busy = signal(false);

  readonly isAdmin = computed(() => this.profile()?.role === 'admin');
  /** Propietario de los datos propios ('local' en modo sin Firebase). */
  readonly uid = computed(() => this.profile()?.uid ?? 'local');
  /** Niños (espacios de datos) a los que accede esta cuenta. */
  readonly children = computed(() => childrenOf(this.profile()));
  /** Niño elegido por esta cuenta (si tiene varios); se recuerda en este dispositivo. */
  private readonly chosen = signal('');
  /** Espacio de datos activo de esta cuenta: el suyo, o el del niño con el que comparte (el elegido, si son varios). */
  readonly dataUid = computed(() => {
    const kids = this.children();
    return kids.includes(this.chosen()) ? this.chosen() : kids[0];
  });
  /** Nombres de los niños a los que accede (para identificarlos en el selector). */
  readonly childNames = signal<Record<string, string>>({});
  readonly name = computed(() => this.profile()?.name || this.email() || 'Alguien');

  /** Nombre con el que se identifica a un niño. */
  childName(uid: string): string {
    return this.childNames()[uid] || 'Niño';
  }

  /** Cambia de niño (solo entre los de esta cuenta) y lo recuerda en este dispositivo. */
  setChild(uid: string): void {
    if (!this.children().includes(uid)) return;
    this.chosen.set(uid);
    try {
      localStorage.setItem('glucokid:child:' + (this.profile()?.uid ?? ''), uid);
    } catch {
      /* sin almacenamiento: solo dura esta sesión */
    }
  }

  private async loadChildNames(self: UserProfile): Promise<void> {
    // Etiqueta del niño: su «nombre de niño»; si no existe, el nombre de la cuenta salvo que sea un administrador
    // (que es una persona y no el niño, p. ej. un padre cuyo espacio guarda los datos del niño)
    const label = (nombreDelNino: string | undefined, name: string, role: string | undefined): string => nombreDelNino?.trim() || (role === 'admin' ? '' : name);
    const names: Record<string, string> = {};
    const etiquetaPropia = label(self.kidName, self.name, self.role);
    if (etiquetaPropia) names[self.uid] = etiquetaPropia;
    try {
      const db = await getDb();
      const firestore = await import('firebase/firestore');
      await Promise.all(
        childrenOf(self)
          .filter((uidNino) => uidNino !== self.uid)
          .map(async (uidNino) => {
            const documentoNino = await firestore.getDoc(firestore.doc(db, 'users', uidNino)).catch(() => null);
            const datosNino = documentoNino?.exists() ? documentoNino.data() : null;
            const etiqueta = datosNino ? label(datosNino['kidName'] as string | undefined, (datosNino['name'] as string) || '', datosNino['role'] as string | undefined) : '';
            if (etiqueta) names[uidNino] = etiqueta;
          }),
      );
    } finally {
      this.childNames.set(names);
    }
  }

  /** Tareas a hacer antes de cerrar sesión (p. ej. retirar este dispositivo de los avisos push). */
  readonly beforeLogout: Array<() => Promise<void>> = [];

  /** Mientras se completa un alta por invitación, onUser no debe decidir 'sin acceso' (el perfil aún no existe). */
  private registering = false;

  private moduloAuth!: typeof import('firebase/auth');
  private auth!: Auth;

  async init(): Promise<void> {
    if (!firebaseEnabled) {
      this.status.set('local');
      return;
    }
    const aplicacionFirebase = await getFirebaseApp();
    this.moduloAuth = await import('firebase/auth');
    this.auth = this.moduloAuth.getAuth(aplicacionFirebase);
    this.moduloAuth.onAuthStateChanged(this.auth, (user) => void this.onUser(user?.uid ?? null, user?.email ?? ''));
  }

  private async onUser(uid: string | null, email: string): Promise<void> {
    if (!uid) {
      this.profile.set(null);
      this.email.set('');
      this.status.set('signedOut');
      return;
    }
    if (this.registering) return;
    this.email.set(email);
    this.status.set('loading');
    try {
      const db = await getDb();
      const firestore = await import('firebase/firestore');
      const documentoPerfil = await firestore.getDoc(firestore.doc(db, 'users', uid));
      const datosPerfil = documentoPerfil.exists() ? documentoPerfil.data() : null;
      if (!datosPerfil || datosPerfil['active'] === false) {
        this.profile.set(null);
        this.status.set('noAccess');
        return;
      }
      this.profile.set({
        uid,
        email,
        name: (datosPerfil['name'] as string) || email,
        role: datosPerfil['role'] === 'admin' ? 'admin' : 'user',
        active: true,
        dataUid: (datosPerfil['dataUid'] as string) || '',
        kidName: (datosPerfil['kidName'] as string) || '',
        dataUids: Array.isArray(datosPerfil['dataUids']) ? (datosPerfil['dataUids'] as unknown[]).filter((valor): valor is string => typeof valor === 'string') : [],
      });
      try {
        this.chosen.set(localStorage.getItem('glucokid:child:' + uid) ?? '');
      } catch {
        this.chosen.set('');
      }
      this.status.set('signedIn');
      if (this.profile()) void this.loadChildNames(this.profile() as UserProfile);
    } catch {
      this.profile.set(null);
      this.status.set('noAccess');
    }
  }

  async login(email: string, password: string): Promise<void> {
    this.error.set('');
    this.busy.set(true);
    try {
      await this.moduloAuth.signInWithEmailAndPassword(this.auth, email.trim(), password);
    } catch (error) {
      this.error.set(this.explain((error as { code?: string }).code ?? ''));
    } finally {
      this.busy.set(false);
    }
  }

  /** Token de sesión actual (para llamar a la función de avisos push). */
  async idToken(): Promise<string> {
    try {
      return (await this.auth?.currentUser?.getIdToken()) ?? '';
    } catch {
      return '';
    }
  }

  async logout(): Promise<void> {
    for (const tarea of this.beforeLogout) await tarea().catch(() => undefined);
    await this.moduloAuth.signOut(this.auth);
    await wipeLocalCache();
    location.reload();
  }

  async sendReset(email: string): Promise<void> {
    await this.moduloAuth.sendPasswordResetEmail(this.auth, email);
  }

  /**
   * Crea una cuenta nueva SIN cerrar la sesión del administrador:
   * se usa una segunda instancia de Firebase solo para ese alta.
   */
  async createAccount(email: string, password: string): Promise<string> {
    const { initializeApp, deleteApp } = await import('firebase/app');
    const { firebaseConfig } = await import('./firebase.config');
    const second = initializeApp(firebaseConfig, 'alta-' + Date.now());
    try {
      const auth2 = this.moduloAuth.getAuth(second);
      const cred = await this.moduloAuth.createUserWithEmailAndPassword(auth2, email.trim(), password);
      const uid = cred.user.uid;
      await this.moduloAuth.signOut(auth2);
      return uid;
    } finally {
      await deleteApp(second);
    }
  }

  /**
   * Alta por invitación: crea la cuenta, y en UNA sola operación guarda su perfil (usuario normal, con los datos
   * del niño de la invitación) y consume la invitación. Si algo falla, la cuenta recién creada se elimina.
   */
  async registerWithInvite(invitacion: InviteItem, name: string, email: string, password: string): Promise<void> {
    this.registering = true;
    let created: import('firebase/auth').User | null = null;
    try {
      const cred = await this.moduloAuth.createUserWithEmailAndPassword(this.auth, email.trim(), password);
      created = cred.user;
      const db = await getDb();
      const firestore = await import('firebase/firestore');
      const mail = cred.user.email ?? email.trim().toLowerCase();
      const batch = firestore.writeBatch(db);
      batch.set(firestore.doc(db, 'users', cred.user.uid), {
        email: mail,
        name: name.trim().slice(0, 80) || mail,
        role: 'user',
        active: true,
        dataUid: invitacion.dataUid,
        invite: invitacion.code,
      });
      batch.delete(firestore.doc(db, 'invites', invitacion.code));
      await batch.commit();
    } catch (error) {
      if (created) await this.moduloAuth.deleteUser(created).catch(() => undefined);
      this.registering = false;
      throw error;
    }
    this.registering = false;
    await this.onUser(created.uid, created.email ?? email.trim());
  }

  explainCode(error: unknown): string {
    return this.explain((error as { code?: string }).code ?? '');
  }

  private explain(code: string): string {
    switch (code) {
      case 'auth/invalid-credential':
      case 'auth/wrong-password':
      case 'auth/user-not-found':
        return 'Correo o contraseña incorrectos.';
      case 'auth/invalid-email':
        return 'El correo no tiene un formato válido.';
      case 'auth/email-already-in-use':
        return 'Ya existe una cuenta con ese correo.';
      case 'auth/weak-password':
        return 'La contraseña es demasiado débil (mínimo 6 caracteres).';
      case 'auth/too-many-requests':
        return 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.';
      case 'auth/network-request-failed':
        return 'Sin conexión. Comprueba tu red.';
      case 'permission-denied':
        return 'No tienes permiso para esta operación.';
      default:
        return 'No se ha podido completar la operación.';
    }
  }
}
