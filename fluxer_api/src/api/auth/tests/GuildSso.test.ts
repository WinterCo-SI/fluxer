// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomUUID} from 'node:crypto';
import {ScimRepository} from '@app/api/auth/services/ScimRepository';
import {
	createAuthHarness,
	createTestAccount,
	createUniqueEmail,
	disableSso,
	enableSso,
	setUserACLs,
	type TestAccount,
} from '@app/api/auth/tests/AuthTestUtils';
import {createUserID} from '@app/api/BrandedTypes';
import {upsertOne} from '@app/api/database/CassandraQueryExecution';
import {LocalDate} from '@app/api/database/LocalDate';
import {
	acceptInvite,
	addMemberRole,
	createChannelInvite,
	createGuild,
	createRole,
	getChannel,
	getMember,
	updateRolePositions,
} from '@app/api/guild/tests/GuildTestUtils';
import {getInstanceConfigRepository, getUserRepository} from '@app/api/middleware/ServiceSingletons';
import {ScimGroups} from '@app/api/Tables';
import type {ApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder, createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {AdminACLs} from '@fluxer/constants/src/AdminACLs';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it} from 'vitest';

describe('Guild SSO group configuration', () => {
	let harness: ApiTestHarness;
	let admin: TestAccount;
	let owner: TestAccount;
	let guildId: string;
	let inviteCode: string;
	let staffRole: string;

	beforeAll(async () => {
		harness = await createAuthHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		await getInstanceConfigRepository().setAppPublicConfig({setup: {configured: true}});
		admin = await setUserACLs(harness, await createTestAccount(harness), [
			AdminACLs.AUTHENTICATE,
			AdminACLs.INSTANCE_CONFIG_UPDATE,
			AdminACLs.INSTANCE_CONFIG_VIEW,
		]);
		owner = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'SSO Guild');
		guildId = guild.id;
		staffRole = (await createRole(harness, owner.token, guildId, {name: 'Staff', permissions: '0'})).id;
		const channel = await getChannel(harness, owner.token, guild.system_channel_id!);
		inviteCode = (await createChannelInvite(harness, owner.token, channel.id)).code;
		await enableSso(harness, admin.token, {enforced: false, allowed_domains: []});
	});

	afterEach(async () => {
		await disableSso(harness, admin.token);
		getInstanceConfigRepository().clearCacheForTesting();
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	function newIdentity(label: string): {sub: string; email: string} {
		return {
			sub: `guild-sso-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
			email: createUniqueEmail(`guild-sso-${label}`),
		};
	}

	async function signInWithToken(
		groups: Array<string>,
		label: string,
		identity = newIdentity(label),
	): Promise<{userId: string; token: string}> {
		const {state, client_binding} = await createBuilderWithoutAuth<{state: string; client_binding: string}>(harness)
			.post('/auth/sso/start')
			.body({})
			.execute();
		const login = await createBuilderWithoutAuth<{user_id: string; token: string}>(harness)
			.post('/auth/sso/complete')
			.body({
				code: JSON.stringify({...identity, groups}),
				state,
				client_binding,
			})
			.expect(200)
			.execute();
		return {userId: login.user_id, token: login.token};
	}

	async function setRoleGroups(token: string, roleId: string, groups: Array<string>, status = 200) {
		return createBuilder<{groups: Array<string>}>(harness, token)
			.put(`/guilds/${guildId}/roles/${roleId}/sso-groups`)
			.body({groups})
			.expect(status)
			.execute();
	}

	it('binds SSO groups per role only for members who can manage that role', async () => {
		const member = await createTestAccount(harness);
		await acceptInvite(harness, member.token, inviteCode);

		const updated = await setRoleGroups(owner.token, staffRole, ['staff', ' staff ', 'leads']);
		expect(updated.groups).toEqual(['leads', 'staff']);
		const config = await createBuilder<{role_mappings: Array<{group: string; role_id: string}>}>(harness, owner.token)
			.get(`/guilds/${guildId}/sso-config`)
			.expect(200)
			.execute();
		expect(config.role_mappings).toEqual(
			expect.arrayContaining([
				{group: 'staff', role_id: staffRole},
				{group: 'leads', role_id: staffRole},
			]),
		);

		await setRoleGroups(member.token, staffRole, [], 403);

		const roleAdminRole = await createRole(harness, owner.token, guildId, {
			name: 'Role Admin',
			permissions: Permissions.MANAGE_ROLES.toString(),
		});
		await addMemberRole(harness, owner.token, guildId, member.userId, roleAdminRole.id);
		await updateRolePositions(harness, owner.token, guildId, [
			{id: roleAdminRole.id, position: 1},
			{id: staffRole, position: 2},
		]);
		await createBuilder<{groups: Array<string>}>(harness, member.token)
			.get(`/guilds/${guildId}/roles/${staffRole}/sso-groups`)
			.expect(200)
			.execute();
		await setRoleGroups(member.token, staffRole, ['staff'], 403);
		await setRoleGroups(member.token, roleAdminRole.id, ['admins'], 403);

		await updateRolePositions(harness, owner.token, guildId, [
			{id: staffRole, position: 1},
			{id: roleAdminRole.id, position: 2},
		]);
		expect((await setRoleGroups(member.token, staffRole, ['staff'])).groups).toEqual(['staff']);
		await setRoleGroups(member.token, guildId, ['staff'], 404);

		await createBuilder(harness, member.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({join_required_groups: ['staff']})
			.expect(403)
			.execute();
		const ignored = await createBuilder<{role_mappings: Array<{group: string; role_id: string}>}>(harness, owner.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({role_mappings: []})
			.expect(200)
			.execute();
		expect(ignored.role_mappings).toEqual([{group: 'staff', role_id: staffRole}]);

		const catalog = await createBuilder<{groups: Array<{name: string; member_count: number | null; source: string}>}>(
			harness,
			member.token,
		)
			.get(`/guilds/${guildId}/sso-groups`)
			.expect(200)
			.execute();
		expect(catalog.groups).toEqual([{name: 'staff', member_count: null, source: 'configured'}]);
	});

	it('pages the group catalog by name prefix', async () => {
		const tag = `cat${randomUUID().slice(0, 8)}`;
		const scim = new ScimRepository();
		for (const [name, members] of [
			[`${tag}-Gamma`, ['1']],
			[`${tag}-alpha`, ['1', '2']],
			[`${tag}-Beta`, []],
		] as const) {
			await scim.upsertGroup({
				partition: 'groups',
				id: randomUUID(),
				display_name: name,
				display_name_lower: name.toLowerCase(),
				external_id: null,
				members: new Set(members),
			});
		}
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({auto_join_groups: [`${tag}-manual`, 'elsewhere']})
			.expect(200)
			.execute();
		interface Page {
			groups: Array<{name: string; member_count: number | null; source: string}>;
			next_after: string | null;
		}
		const page = (query: string) =>
			createBuilder<Page>(harness, owner.token).get(`/guilds/${guildId}/sso-groups?${query}`).expect(200).execute();

		const first = await page(`q=${tag.toUpperCase()}&limit=2`);
		expect(first.groups).toEqual([
			{name: `${tag}-manual`, member_count: null, source: 'configured'},
			{name: `${tag}-alpha`, member_count: 2, source: 'scim'},
			{name: `${tag}-Beta`, member_count: 0, source: 'scim'},
		]);
		expect(first.next_after).toBe(`${tag}-beta`);
		const second = await page(`q=${tag}&limit=2&after=${first.next_after}`);
		expect(second.groups.map((group) => group.name)).toEqual([`${tag}-Gamma`]);
		expect(second.next_after).toBeNull();

		// The picker sends an empty q before anything is typed.
		await page('q=&after=&limit=1');
		expect((await page(`q=${tag}-zzz`)).groups).toEqual([]);

		// A search matches anywhere in the name, not only at its start.
		await scim.upsertGroup({
			partition: 'groups',
			id: randomUUID(),
			display_name: `[AUTO] ${tag} 兴趣小组管理员`,
			display_name_lower: `[auto] ${tag} 兴趣小组管理员`,
			external_id: null,
			members: new Set(['1']),
		});
		const inner = await page(`q=${encodeURIComponent('兴趣')}&limit=5`);
		expect(inner.groups.map((group) => group.name)).toContain(`[AUTO] ${tag} 兴趣小组管理员`);
	});

	it('backfills groups missing from the name index once', async () => {
		const scim = new ScimRepository();
		const tag = `bf${randomUUID().slice(0, 8)}`;
		// Written straight to scim_groups, as SCIM did before the name index existed.
		await upsertOne(
			ScimGroups.insert({
				partition: 'groups',
				id: randomUUID(),
				display_name: `${tag}-Old`,
				display_name_lower: `${tag}-old`,
				external_id: null,
				members: new Set(['1', '2']),
			}),
		);
		expect(await scim.listGroupPage(tag, null, 5)).toEqual([]);
		expect(await scim.backfillGroupNameIndex()).toBeGreaterThan(0);
		expect((await scim.listGroupPage(tag, null, 5)).map((row) => [row.display_name, row.member_count])).toEqual([
			[`${tag}-Old`, 2],
		]);
		expect(await scim.backfillGroupNameIndex()).toBe(0);
	});

	it('auto-joins and grants mapped roles from SSO groups', async () => {
		await setRoleGroups(owner.token, staffRole, ['staff']);
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({auto_join_groups: ['staff']})
			.expect(200)
			.execute();

		const {userId} = await signInWithToken(['staff'], 'auto');
		const member = await getMember(harness, owner.token, guildId, userId);
		expect(member.roles).toContain(staffRole);
	});

	it('removes members auto-added by SSO groups once they leave every auto-join group', async () => {
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({auto_join_groups: ['staff']})
			.expect(200)
			.execute();

		const autoIdentity = newIdentity('auto-leave');
		const auto = await signInWithToken(['staff'], 'auto-leave', autoIdentity);
		await getMember(harness, owner.token, guildId, auto.userId);

		const invitedIdentity = newIdentity('invited-stay');
		const invited = await signInWithToken([], 'invited-stay', invitedIdentity);
		const users = getUserRepository();
		const invitedUser = await users.findUnique(createUserID(BigInt(invited.userId)));
		await users.patchUpsert(invitedUser!.id, {date_of_birth: LocalDate.fromString('2000-01-01')}, invitedUser!.toRow());
		await acceptInvite(harness, invited.token, inviteCode);
		await signInWithToken(['staff'], 'invited-stay', invitedIdentity);

		await signInWithToken([], 'auto-leave', autoIdentity);
		await signInWithToken([], 'invited-stay', invitedIdentity);

		await createBuilder(harness, owner.token).get(`/guilds/${guildId}/members/${auto.userId}`).expect(404).execute();
		await getMember(harness, owner.token, guildId, invited.userId);
	});

	it('restricts joining through invites to members of allowed SSO groups', async () => {
		await setRoleGroups(owner.token, staffRole, ['staff']);
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({join_required_groups: ['staff']})
			.expect(200)
			.execute();

		const denied = await signInWithToken(['other'], 'denied');
		await createBuilder(harness, denied.token).post(`/invites/${inviteCode}`).body(null).expect(403).execute();

		const allowed = await signInWithToken(['staff'], 'allowed');
		const users = getUserRepository();
		const allowedUser = await users.findUnique(createUserID(BigInt(allowed.userId)));
		await users.patchUpsert(allowedUser!.id, {date_of_birth: LocalDate.fromString('2000-01-01')}, allowedUser!.toRow());
		await createBuilder(harness, allowed.token).post(`/invites/${inviteCode}`).body(null).expect(200).execute();
		const member = await getMember(harness, owner.token, guildId, allowed.userId);
		expect(member.roles).toContain(staffRole);
	});
});
