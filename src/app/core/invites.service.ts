import { Injectable, inject, signal } from '@angular/core';
import { AuthService } from './auth.service';
import { getDb } from './firebase-app';
import { InviteItem, UserProfile } from './models';

const MS_POR_DIA = 24 * 3600 * 1000;

/** Código aleatorio de 144 bits (24 caracteres URL-safe): imposible de adivinar. */
function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const CODE_RE = /^[A-Za-z0-9_-]{20,64}$/;

function fromDoc(code: string, datos: Record<string, unknown>): InviteItem {
  return {
    code,
    dataUid: String(datos['dataUid'] ?? ''),
    spaceName: String(datos['spaceName'] ?? ''),
    label: String(datos['label'] ?? ''),
    createdByName: String(datos['createdByName'] ?? ''),
    createdAt: Number(datos['createdAt'] ?? 0),
    expiresAt: Number(datos['expiresAt'] ?? 0),
  };
}

/**
 * Invitaciones de alta: el administrador genera un enlace de un solo uso y con caducidad; la persona
 * invitada crea su cuenta desde ese enlace y queda enlazada al niño como usuario normal.
 * Lo que impide abusar es el servidor: las reglas de Firestore (ver firestore.rules).
 */
@Injectable({ providedIn: 'root' })
export class InvitesService {
  private readonly auth = inject(AuthService);
  readonly list = signal<InviteItem[]>([]);

  link(code: string): string {
    return `${location.origin}/unirse/${code}`;
  }

  /** Lectura pública de UNA invitación (hay que conocer su código). Devuelve null si no existe o ya se usó. */
  async peek(code: string): Promise<InviteItem | null> {
    if (!CODE_RE.test(code)) return null;
    const db = await getDb();
    const firestore = await import('firebase/firestore');
    const documento = await firestore.getDoc(firestore.doc(db, 'invites', code));
    return documento.exists() ? fromDoc(code, documento.data()) : null;
  }

  /** Solo administradores. */
  async load(): Promise<void> {
    const db = await getDb();
    const firestore = await import('firebase/firestore');
    const resultado = await firestore.getDocs(firestore.collection(db, 'invites'));
    this.list.set(resultado.docs.map((documento) => fromDoc(documento.id, documento.data())).sort((primero, segundo) => segundo.createdAt - primero.createdAt));
  }

  async create(space: UserProfile, label: string, days: number): Promise<InviteItem> {
    const db = await getDb();
    const firestore = await import('firebase/firestore');
    const ahora = Date.now();
    const item: InviteItem = {
      code: randomCode(),
      dataUid: space.uid,
      spaceName: space.kidName?.trim() || space.name,
      label: label.trim().slice(0, 60),
      createdByName: this.auth.name(),
      createdAt: ahora,
      expiresAt: ahora + days * MS_POR_DIA,
    };
    const { code, ...data } = item;
    await firestore.setDoc(firestore.doc(db, 'invites', code), data);
    await this.load();
    return item;
  }

  async revoke(code: string): Promise<void> {
    const db = await getDb();
    const firestore = await import('firebase/firestore');
    await firestore.deleteDoc(firestore.doc(db, 'invites', code));
    await this.load();
  }
}
