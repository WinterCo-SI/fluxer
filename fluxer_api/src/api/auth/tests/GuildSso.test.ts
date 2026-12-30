// SPDX-License-Identifier: AGPL-3.0-or-later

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
import {LocalDate} from '@app/api/database/LocalDate';
import {
	acceptInvite,
	addMemberRole,
	createChannelInvite,
	createGuild,
	createRole,
	getChannel,
	getMember,
} from '@app/api/guild/tests/GuildTestUtils';
import {getInstanceConfigRepository, getUserRepository} from '@app/api/middleware/ServiceSingletons';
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

	async function signInWithToken(groups: Array<string>, label: string): Promise<{userId: string; token: string}> {
		const {state, client_binding} = await createBuilderWithoutAuth<{state: string; client_binding: string}>(harness)
			.post('/auth/sso/start')
			.body({})
			.execute();
		const login = await createBuilderWithoutAuth<{user_id: string; token: string}>(harness)
			.post('/auth/sso/complete')
			.body({
				code: JSON.stringify({
					sub: `guild-sso-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
					email: createUniqueEmail(`guild-sso-${label}`),
					groups,
				}),
				state,
				client_binding,
			})
			.expect(200)
			.execute();
		return {userId: login.user_id, token: login.token};
	}

	it('lets owners configure mappings and requires the matching permission', async () => {
		const member = await createTestAccount(harness);
		await acceptInvite(harness, member.token, inviteCode);

		const updated = await createBuilder<{role_mappings: Array<{group: string; role_id: string}>}>(harness, owner.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({role_mappings: [{group: 'staff', role_id: staffRole}]})
			.expect(200)
			.execute();
		expect(updated.role_mappings).toEqual([{group: 'staff', role_id: staffRole}]);

		await createBuilder(harness, member.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({role_mappings: [{group: 'staff', role_id: staffRole}]})
			.expect(403)
			.execute();

		const roleAdminRole = await createRole(harness, owner.token, guildId, {
			name: 'Role Admin',
			permissions: Permissions.MANAGE_ROLES.toString(),
		});
		await addMemberRole(harness, owner.token, guildId, member.userId, roleAdminRole.id);
		await createBuilder(harness, member.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({role_mappings: []})
			.expect(200)
			.execute();
		await createBuilder(harness, member.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({join_required_groups: ['staff']})
			.expect(403)
			.execute();
	});

	it('auto-joins and grants mapped roles from SSO groups', async () => {
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({
				role_mappings: [{group: 'staff', role_id: staffRole}],
				auto_join_groups: ['staff'],
			})
			.expect(200)
			.execute();

		const {userId} = await signInWithToken(['staff'], 'auto');
		const member = await getMember(harness, owner.token, guildId, userId);
		expect(member.roles).toContain(staffRole);
	});

	it('restricts joining through invites to members of allowed SSO groups', async () => {
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guildId}/sso-config`)
			.body({
				role_mappings: [{group: 'staff', role_id: staffRole}],
				join_required_groups: ['staff'],
			})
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
