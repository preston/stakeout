// Author: Preston Lee

import { Component, OnInit, computed, inject, signal, DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { form, FormField } from '@angular/forms/signals';
import { firstValueFrom } from 'rxjs';
import { STAKEOUT_PRIVILEGE_CODES, type AccessGroupDto, type PrivilegeCode, type RoleAssignmentDto, type RoleDto, type UserDto } from '@stakeout/core';
import { API_URL } from '../../core/services/auth.service';
import { apiErrorMessage } from '../../core/utils/api-error.util';

const labels: Record<PrivilegeCode, string> = {
  'stakeout.system.manage': 'System management',
  'stakeout.profile.manage': 'Profile',
  'stakeout.dashboard.manage': 'Dashboards',
};

@Component({ selector: 'app-roles', imports: [FormField], templateUrl: './roles.component.html' })
export class RolesComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);
  readonly privilegeCodes = STAKEOUT_PRIVILEGE_CODES;
  readonly privilegeLabel = labels;
  readonly roles = signal<RoleDto[]>([]);
  readonly users = signal<UserDto[]>([]);
  readonly groups = signal<AccessGroupDto[]>([]);
  readonly assignments = signal<RoleAssignmentDto[]>([]);
  readonly selectedId = signal<string | null>(null);
  readonly creating = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly message = signal('');
  readonly assignUserId = signal('');
  readonly assignGroupId = signal('');
  readonly draft = signal({ name: '', description: '', privileges: [] as PrivilegeCode[] });
  readonly roleForm = form(this.draft);
  readonly selected = computed(() => this.roles().find(role => role.id === this.selectedId()) ?? null);
  readonly selectedAssignments = computed(() => this.assignments().filter(assignment => assignment.roleId === this.selectedId()));

  ngOnInit(): void { void this.load(); }
  async load(): Promise<void> {
    try {
      const [roles, users, groups, assignments] = await Promise.all([
        firstValueFrom(this.http.get<RoleDto[]>(`${API_URL}/rbac/roles`).pipe(takeUntilDestroyed(this.destroyRef))),
        firstValueFrom(this.http.get<UserDto[]>(`${API_URL}/admin/users`).pipe(takeUntilDestroyed(this.destroyRef))),
        firstValueFrom(this.http.get<AccessGroupDto[]>(`${API_URL}/rbac/groups`).pipe(takeUntilDestroyed(this.destroyRef))),
        firstValueFrom(this.http.get<RoleAssignmentDto[]>(`${API_URL}/rbac/assignments`).pipe(takeUntilDestroyed(this.destroyRef))),
      ]);
      this.roles.set(roles); this.users.set(users); this.groups.set(groups); this.assignments.set(assignments);
    } catch (error) { this.error.set(apiErrorMessage(error)); }
  }
  select(role: RoleDto): void {
    this.creating.set(false); this.selectedId.set(role.id); this.error.set(''); this.message.set('');
    this.draft.set({ name: role.name, description: role.description ?? '', privileges: [...role.privileges] });
  }
  create(): void {
    this.creating.set(true); this.selectedId.set(null); this.error.set(''); this.message.set('');
    this.draft.set({ name: '', description: '', privileges: ['stakeout.profile.manage'] });
  }
  toggle(code: PrivilegeCode, checked: boolean): void {
    this.draft.update(draft => ({ ...draft, privileges: checked ? [...new Set([...draft.privileges, code])] : draft.privileges.filter(item => item !== code) }));
  }
  async save(event: Event): Promise<void> {
    event.preventDefault();
    await this.run(async () => {
      const body = this.draft();
      const role = await firstValueFrom((this.creating()
        ? this.http.post<RoleDto>(`${API_URL}/rbac/roles`, body)
        : this.http.patch<RoleDto>(`${API_URL}/rbac/roles/${this.selectedId()}`, body)).pipe(takeUntilDestroyed(this.destroyRef)));
      this.creating.set(false); this.selectedId.set(role.id); this.message.set('Role saved.'); await this.load();
    });
  }
  async remove(): Promise<void> {
    const role = this.selected();
    if (!role || !window.confirm(`Delete ${role.name}?`)) return;
    await this.run(async () => {
      await firstValueFrom(this.http.delete(`${API_URL}/rbac/roles/${role.id}`).pipe(takeUntilDestroyed(this.destroyRef)));
      this.selectedId.set(null); this.message.set('Role deleted.'); await this.load();
    });
  }
  async assignUser(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.selectedId() || !this.assignUserId()) return;
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${API_URL}/rbac/assignments`, { roleId: this.selectedId(), userId: this.assignUserId() }).pipe(takeUntilDestroyed(this.destroyRef)));
      this.assignUserId.set(''); this.message.set('Role assigned.'); await this.load();
    });
  }
  async assignGroup(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.selectedId() || !this.assignGroupId()) return;
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${API_URL}/rbac/assignments`, { roleId: this.selectedId(), groupId: this.assignGroupId() }).pipe(takeUntilDestroyed(this.destroyRef)));
      this.assignGroupId.set(''); this.message.set('Role assigned.'); await this.load();
    });
  }
  async unassign(assignment: RoleAssignmentDto): Promise<void> {
    await this.run(async () => {
      await firstValueFrom(this.http.delete(`${API_URL}/rbac/assignments/${assignment.id}`).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set('Assignment removed.'); await this.load();
    });
  }
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true); this.error.set(''); this.message.set('');
    try { await action(); }
    catch (error) { if (!this.destroyRef.destroyed) this.error.set(apiErrorMessage(error)); }
    finally { if (!this.destroyRef.destroyed) this.busy.set(false); }
  }
}
