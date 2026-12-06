import { Injectable, computed, inject, signal } from '@angular/core';
import { AuthService } from './auth.service';
import { getDb } from './firebase-app';
import { childrenOf, isCaregiver } from './children';
import { Role, UserProfile } from './models';

/** Gestión de cuentas (solo administradores; las reglas de Firestore lo exigen en el servidor). */
@Injectable({ providedIn: 'root' })
export class UsersService {
  private readonly auth = inject(AuthService);
  readonly list = signal<UserProfile[]>([]);
  /** Cuentas que tienen datos propios (las demás comparten los de otra). */
  readonly spaces = computed(() => this.list().filter((usuario) => !isCaregiver(usuario)));
  /** Cómo se llama el niño de un espacio: su «nombre de niño» o, si falta, el de la cuenta. */
  kidLabel(perfil: UserProfile | undefined | null): string {
    return perfil?.kidName?.trim() || perfil?.name || '—';
  }

  /** Cuentas que acceden al niño `uid` (sin contarlo a él mismo). */
  caregiversOf(uid: string): UserProfile[] {
    return this.list().filter((usuario) => usuario.uid !== uid && isCaregiver(usuario) && childrenOf(usuario).includes(uid));
  }

  async load(): Promise<void> {
    const db = await getDb();
    const firestore = await import('firebase/firestore');
    const consulta = await firestore.getDocs(firestore.collection(db, 'users'));
    const users = consulta.docs.map((documento) => {
      const datos = documento.data();
      return {
        uid: documento.id,
        email: (datos['email'] as string) ?? '',
        name: (datos['name'] as string) || (datos['email'] as string) || documento.id,
        role: (datos['role'] === 'admin' ? 'admin' : 'user') as Role,
        active: datos['active'] !== false,
        dataUid: (datos['dataUid'] as string) || '',
        kidName: (datos['kidName'] as string) || '',
        dataUids: Array.isArray(datos['dataUids']) ? (datos['dataUids'] as unknown[]).filter((valor): valor is string => typeof valor === 'string') : [],
      } satisfies UserProfile;
    });
    users.sort((primero, segundo) => primero.name.localeCompare(segundo.name, 'es'));
    this.list.set(users);
  }

  async create(name: string, email: string, password: string, role: Role, dataUid = '', kidName = ''): Promise<void> {
    const uid = await this.auth.createAccount(email, password);
    await this.save({ uid, email: email.trim(), name: name.trim() || email.trim(), role, active: true, dataUid, kidName: dataUid ? '' : kidName });
    await this.load();
  }

  async save(perfil: UserProfile): Promise<void> {
    const db = await getDb();
    const firestore = await import('firebase/firestore');
    await firestore.setDoc(firestore.doc(db, 'users', perfil.uid), {
      email: perfil.email,
      name: perfil.name,
      role: perfil.role,
      active: perfil.active,
      dataUid: perfil.dataUid || '',
      dataUids: perfil.dataUids ?? [],
      kidName: perfil.kidName?.trim() || '',
    });
  }
}
