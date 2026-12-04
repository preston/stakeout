// Author: Preston Lee

import { Component, OnInit, computed, inject, signal, DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { HttpClient } from '@angular/common/http';
import { form, FormField } from '@angular/forms/signals';
import { firstValueFrom } from 'rxjs';
import type { AccessGroupDto, GroupMembershipDto, UserDto } from '@stakeout/core';
import { API_URL } from '../../core/services/auth.service';
import { apiErrorMessage } from '../../core/utils/api-error.util';

@Component({ selector: 'app-groups', imports: [FormField], templateUrl: './groups.component.html' })
export class GroupsComponent implements OnInit {
  private readonly http = inject(HttpClient);
  private readonly destroyRef = inject(DestroyRef);
  readonly groups = signal<AccessGroupDto[]>([]);
  readonly users = signal<UserDto[]>([]);
  readonly members = signal<GroupMembershipDto[]>([]);
  readonly selectedId = signal<string | null>(null);
  readonly creating = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');
  readonly message = signal('');
  private memberRequest = 0;
  readonly membersLoading = signal(false);
  readonly memberUserId = signal('');
  readonly draft = signal({ name: '', description: '' });
  readonly groupForm = form(this.draft);
  readonly selected = computed(() => this.groups().find(group => group.id === this.selectedId()) ?? null);

  ngOnInit(): void { void this.load(); }
  async load(): Promise<void> {
    try {
      const [groups, users] = await Promise.all([
        firstValueFrom(this.http.get<AccessGroupDto[]>(`${API_URL}/rbac/groups`).pipe(takeUntilDestroyed(this.destroyRef))),
        firstValueFrom(this.http.get<UserDto[]>(`${API_URL}/admin/users`).pipe(takeUntilDestroyed(this.destroyRef))),
      ]);
      this.groups.set(groups); this.users.set(users);
      if (this.selectedId()) await this.loadMembers(this.selectedId()!);
    } catch (error) { this.error.set(apiErrorMessage(error)); }
  }
  select(group: AccessGroupDto): void {
    if (this.busy()) return;
    this.members.set([]); this.memberUserId.set('');
    this.creating.set(false); this.selectedId.set(group.id); this.error.set(''); this.message.set('');
    this.draft.set({ name: group.name, description: group.description ?? '' });
    void this.loadMembers(group.id);
  }
  create(): void {
    this.memberRequest++;
    this.creating.set(true); this.selectedId.set(null); this.members.set([]); this.error.set(''); this.message.set('');
    this.draft.set({ name: '', description: '' });
  }
  async save(event: Event): Promise<void> {
    event.preventDefault();
    if (this.selected()?.scimManaged) return;
    await this.run(async () => {
      const body = { name: this.draft().name, description: this.draft().description };
      const group = await firstValueFrom((this.creating()
        ? this.http.post<AccessGroupDto>(`${API_URL}/rbac/groups`, body)
        : this.http.patch<AccessGroupDto>(`${API_URL}/rbac/groups/${this.selectedId()}`, body)).pipe(takeUntilDestroyed(this.destroyRef)));
      this.creating.set(false); this.selectedId.set(group.id); this.message.set('Group saved.');
      await this.load();
    });
  }
  async remove(): Promise<void> {
    const group = this.selected();
    if (!group || group.scimManaged || !window.confirm(`Delete ${group.name}?`)) return;
    await this.run(async () => {
      await firstValueFrom(this.http.delete<void>(`${API_URL}/rbac/groups/${group.id}`).pipe(takeUntilDestroyed(this.destroyRef)));
      this.selectedId.set(null); this.message.set('Group deleted.'); await this.load();
    });
  }
  async addMember(event: Event): Promise<void> {
    event.preventDefault();
    const group = this.selected();
    if (!group || group.scimManaged || !this.memberUserId()) return;
    await this.run(async () => {
      await firstValueFrom(this.http.post(`${API_URL}/rbac/memberships`, { groupId: group.id, userId: this.memberUserId() }).pipe(takeUntilDestroyed(this.destroyRef)));
      this.memberUserId.set(''); this.message.set('Member added.'); await this.loadMembers(group.id); await this.load();
    });
  }
  async removeMember(membership: GroupMembershipDto): Promise<void> {
    if (membership.groupId !== this.selectedId() || this.membersLoading()) return;
    await this.run(async () => {
      await firstValueFrom(this.http.delete(`${API_URL}/rbac/memberships/${membership.id}`).pipe(takeUntilDestroyed(this.destroyRef)));
      this.message.set('Member removed.'); await this.loadMembers(membership.groupId); await this.load();
    });
  }
  private async loadMembers(groupId: string): Promise<void> {
    const request = ++this.memberRequest;
    this.membersLoading.set(true);
    try {
      const members = await firstValueFrom(this.http.get<GroupMembershipDto[]>(`${API_URL}/rbac/memberships`, { params: { groupId } }).pipe(takeUntilDestroyed(this.destroyRef)));
      if (!this.destroyRef.destroyed && request === this.memberRequest && groupId === this.selectedId()) this.members.set(members);
    } catch (error) {
      if (!this.destroyRef.destroyed && request === this.memberRequest) { this.members.set([]); this.error.set(apiErrorMessage(error)); }
    } finally { if (!this.destroyRef.destroyed && request === this.memberRequest) this.membersLoading.set(false); }
  }
  private async run(action: () => Promise<void>): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true); this.error.set(''); this.message.set('');
    try { await action(); }
    catch (error) { if (!this.destroyRef.destroyed) this.error.set(apiErrorMessage(error)); }
    finally { if (!this.destroyRef.destroyed) this.busy.set(false); }
  }
}
