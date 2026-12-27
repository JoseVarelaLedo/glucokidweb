import { inject } from '@angular/core';
import { Router, Routes } from '@angular/router';
import { AuthService } from './core/auth.service';

const adminOnly = () => {
  const auth = inject(AuthService);
  return auth.isAdmin() ? true : inject(Router).parseUrl('/registro');
};

export const routes: Routes = [
  { path: '', pathMatch: 'full', redirectTo: 'registro' },
  { path: 'registro', title: 'Registro · GlucoKid', loadComponent: () => import('./pages/registro/registro').then((modulo) => modulo.Registro) },
  { path: 'calculadora', title: 'Calculadora · GlucoKid', loadComponent: () => import('./pages/calculadora/calculadora').then((modulo) => modulo.Calculadora) },
  { path: 'alimentos', title: 'Alimentos · GlucoKid', loadComponent: () => import('./pages/alimentos/alimentos').then((modulo) => modulo.Alimentos) },
  { path: 'recomendaciones', title: 'Recomendaciones · GlucoKid', loadComponent: () => import('./pages/recomendaciones/recomendaciones').then((modulo) => modulo.Recomendaciones) },
  { path: 'docs', title: 'Documentación · GlucoKid', loadComponent: () => import('./pages/docs/docs-list').then((modulo) => modulo.DocsList) },
  { path: 'docs/:slug', title: 'Documento · GlucoKid', loadComponent: () => import('./pages/docs/doc-view').then((modulo) => modulo.DocView) },
  { path: 'ajustes', title: 'Ajustes · GlucoKid', loadComponent: () => import('./pages/ajustes/ajustes').then((modulo) => modulo.Ajustes) },
  { path: 'usuarios', title: 'Usuarios · GlucoKid', canActivate: [adminOnly], loadComponent: () => import('./pages/usuarios/usuarios').then((modulo) => modulo.Usuarios) },
  // Pantalla pública de alta por invitación: la dibuja el propio shell (ver app.ts / app.html)
  { path: 'unirse/:code', children: [] },
  { path: '**', redirectTo: 'registro' },
];
