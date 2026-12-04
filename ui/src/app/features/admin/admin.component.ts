// Author: Preston Lee

import { Component } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';

@Component({ selector: 'app-admin', imports: [RouterLink, RouterLinkActive, RouterOutlet], template: `
  <div id="system-administration" class="container-fluid p-4">
    <h1 class="h3 mb-4">Administration</h1>
    <div class="row g-3">
      <aside class="col-12 col-lg-3"><nav class="list-group" aria-label="Administration sections">
        <a id="admin-section-users" class="list-group-item list-group-item-action" routerLink="/system/users" routerLinkActive="active">Users</a>
        <a id="admin-section-groups" class="list-group-item list-group-item-action" routerLink="/system/groups" routerLinkActive="active">Groups</a>
        <a id="admin-section-roles" class="list-group-item list-group-item-action" routerLink="/system/roles" routerLinkActive="active">Roles</a>
        <a id="admin-section-alerts" class="list-group-item list-group-item-action" routerLink="/system/alerts" routerLinkActive="active">Alerts</a>
        <a id="admin-section-maintenance" class="list-group-item list-group-item-action" routerLink="/system/maintenance" routerLinkActive="active">Maintenance</a>
        <a id="admin-section-jobs" class="list-group-item list-group-item-action" routerLink="/system/jobs" routerLinkActive="active">Jobs</a>
      </nav></aside>
      <section class="col-12 col-lg-9"><router-outlet /></section>
    </div>
  </div>` })
export class AdminComponent {}
