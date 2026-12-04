// Author: Preston Lee

import { Routes } from '@angular/router';
import { DashboardComponent } from './features/dashboard/dashboard.component';
import { HomeComponent } from './features/home/home.component';
import { privilegeGuard } from './core/services/auth.guard';
import { STAKEOUT_PRIV_PROFILE_MANAGE, STAKEOUT_PRIV_SYSTEM_MANAGE } from '@stakeout/core';

export const routes: Routes = [
  { path: 'login', loadComponent: () => import('./features/auth/login.component').then(m => m.LoginComponent) },
  { path: 'profile', canActivate: [privilegeGuard(STAKEOUT_PRIV_PROFILE_MANAGE)], loadComponent: () => import('./features/profile/profile.component').then(m => m.ProfileComponent) },
  { path: 'system', canActivate: [privilegeGuard(STAKEOUT_PRIV_SYSTEM_MANAGE)], loadComponent: () => import('./features/admin/admin.component').then(m => m.AdminComponent), children: [
    { path: '', pathMatch: 'full', redirectTo: 'users' },
    { path: 'users', loadComponent: () => import('./features/admin/users.component').then(m => m.UsersComponent) },
    { path: 'groups', loadComponent: () => import('./features/admin/groups.component').then(m => m.GroupsComponent) },
    { path: 'roles', loadComponent: () => import('./features/admin/roles.component').then(m => m.RolesComponent) },
    { path: 'alerts', loadComponent: () => import('./features/admin/alerts.component').then(m => m.AlertsComponent) },
    { path: 'maintenance', loadComponent: () => import('./features/admin/maintenance.component').then(m => m.MaintenanceComponent) },
    { path: 'jobs', loadComponent: () => import('./features/admin/jobs.component').then(m => m.JobsComponent) },
  ] },
  { path: '', component: HomeComponent, children: [{ path: 'dashboards/:id', component: DashboardComponent }] },
  { path: '**', redirectTo: '' },
];
