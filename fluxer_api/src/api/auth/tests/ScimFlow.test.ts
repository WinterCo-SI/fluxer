// SPDX-License-Identifier: AGPL-3.0-or-later

import {SsoGroupRepository} from '@app/api/auth/services/SsoGroupRepository';
import {
	createAuthHarness,
	createTestAccount,
	enableSso,
	setUserACLs,
	type TestAccount,
} from '@app/api/auth/tests/AuthTestUtils';
import {createUserID} from '@app/api/BrandedTypes';
import {createGuild, createRole, getMember} from '@app/api/guild/tests/GuildTestUtils';
import type {ApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {afterAll, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const SCIM_TOKEN = 'scim-test-token-0123456789abcdef0123456789abcdef';

function authHeaders(token: string = SCIM_TOKEN): Record<string, string> {
	return {authorization: `Bearer ${token}`};
}

describe('SCIM provisioning', () => {
	let harness: ApiTestHarness;
	let admin: TestAccount;

	beforeAll(async () => {
		harness = await createAuthHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		admin = await createTestAccount(harness);
		admin = await setUserACLs(harness, admin, ['admin:authenticate', 'instance:config:update', 'instance:config:view']);
		await enableSso(harness, admin.token, {
			protocol: 'oidc',
			issuer: 'https://idp.example.com',
			allowed_domains: [],
			enforced: false,
			scim_enabled: true,
			scim_token: SCIM_TOKEN,
		});
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	it('rejects missing or wrong bearer token', async () => {
		const missing = await harness.requestJson({path: '/scim/v2/Users', method: 'GET'});
		expect(missing.status).toBe(401);
		const wrong = await harness.requestJson({
			path: '/scim/v2/Users',
			method: 'GET',
			headers: authHeaders('wrong-token'),
		});
		expect(wrong.status).toBe(401);
	});

	it('provisions, finds, updates and deactivates a user', async () => {
		const created = await harness.requestJson({
			path: '/scim/v2/Users',
			method: 'POST',
			headers: authHeaders(),
			body: {
				schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
				userName: 'scim-user@example.com',
				externalId: 'seat-group-42',
				displayName: 'SCIM User',
				emails: [{value: 'scim-user@example.com', primary: true}],
				active: true,
			},
		});
		expect(created.status).toBe(201);
		const user = (await created.json()) as {id: string; userName: string; active: boolean};
		expect(user.userName).toBe('scim-user@example.com');
		expect(user.active).toBe(true);

		const found = await harness.requestJson({
			path: `/scim/v2/Users?filter=${encodeURIComponent('userName eq "scim-user@example.com"')}`,
			headers: authHeaders(),
		});
		expect(found.status).toBe(200);
		const list = (await found.json()) as {totalResults: number; Resources: Array<{id: string}>};
		expect(list.totalResults).toBe(1);
		expect(list.Resources[0]?.id).toBe(user.id);

		const patched = await harness.requestJson({
			path: `/scim/v2/Users/${user.id}`,
			method: 'PATCH',
			headers: authHeaders(),
			body: {
				schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
				Operations: [{op: 'replace', path: 'active', value: false}],
			},
		});
		expect(patched.status).toBe(200);
		expect(((await patched.json()) as {active: boolean}).active).toBe(false);

		const reactivated = await harness.requestJson({
			path: `/scim/v2/Users/${user.id}`,
			method: 'PATCH',
			headers: authHeaders(),
			body: {
				schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
				Operations: [{op: 'replace', path: 'active', value: true}],
			},
		});
		expect(reactivated.status).toBe(200);
		expect(((await reactivated.json()) as {active: boolean}).active).toBe(true);
	});

	it('applies SCIM group changes to guild role mappings and auto-join', async () => {
		const owner = await createTestAccount(harness);
		const guild = await createGuild(harness, owner.token, 'SCIM Guild');
		const staffRole = (await createRole(harness, owner.token, guild.id, {name: 'Staff', permissions: '0'})).id;
		await createBuilder(harness, owner.token)
			.put(`/guilds/${guild.id}/roles/${staffRole}/sso-groups`)
			.body({groups: ['staff']})
			.expect(200)
			.execute();
		await createBuilder(harness, owner.token)
			.patch(`/guilds/${guild.id}/sso-config`)
			.body({auto_join_groups: ['staff']})
			.expect(200)
			.execute();
		const created = await harness.requestJson({
			path: '/scim/v2/Users',
			method: 'POST',
			headers: authHeaders(),
			body: {
				userName: 'scim-auto@example.com',
				displayName: 'SCIM Auto',
				emails: [{value: 'scim-auto@example.com', primary: true}],
				active: true,
			},
		});
		expect(created.status).toBe(201);
		const user = (await created.json()) as {id: string};
		const group = await harness.requestJson({
			path: '/scim/v2/Groups',
			method: 'POST',
			headers: authHeaders(),
			body: {displayName: 'staff', members: [{value: user.id}]},
		});
		expect(group.status).toBe(201);
		const member = await getMember(harness, owner.token, guild.id, user.id);
		expect(member.roles).toContain(staffRole);

		const catalog = await createBuilder<{groups: Array<{name: string; member_count: number | null; source: string}>}>(
			harness,
			owner.token,
		)
			.get(`/guilds/${guild.id}/sso-groups`)
			.expect(200)
			.execute();
		expect(catalog.groups).toEqual([{name: 'staff', member_count: 1, source: 'scim'}]);

		const leadsRole = (await createRole(harness, owner.token, guild.id, {name: 'Leads', permissions: '0'})).id;
		await createBuilder(harness, owner.token)
			.put(`/guilds/${guild.id}/roles/${leadsRole}/sso-groups`)
			.body({groups: ['staff']})
			.expect(200)
			.execute();
		await vi.waitFor(async () => {
			const boundLater = await getMember(harness, owner.token, guild.id, user.id);
			expect(boundLater.roles).toEqual(expect.arrayContaining([staffRole, leadsRole]));
		});
	});

	it('tracks group membership changes on the user SSO groups', async () => {
		const created = await harness.requestJson({
			path: '/scim/v2/Users',
			method: 'POST',
			headers: authHeaders(),
			body: {
				userName: 'group-user@example.com',
				displayName: 'Group User',
				emails: [{value: 'group-user@example.com', primary: true}],
				active: true,
			},
		});
		expect(created.status).toBe(201);
		const user = (await created.json()) as {id: string};
		const groupResponse = await harness.requestJson({
			path: '/scim/v2/Groups',
			method: 'POST',
			headers: authHeaders(),
			body: {displayName: 'staff', members: [{value: user.id}]},
		});
		expect(groupResponse.status).toBe(201);
		const group = (await groupResponse.json()) as {id: string; displayName: string; members: Array<{value: string}>};
		expect(group.members).toEqual([{value: user.id}]);

		const repository = new SsoGroupRepository();
		const userId = createUserID(BigInt(user.id));
		expect(await repository.getEffectiveGroups(userId)).toEqual(new Set(['staff']));

		const patched = await harness.requestJson({
			path: `/scim/v2/Groups/${group.id}`,
			method: 'PATCH',
			headers: authHeaders(),
			body: {
				schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
				Operations: [{op: 'remove', path: `members[value eq "${user.id}"]`}],
			},
		});
		expect(patched.status).toBe(200);
		expect(((await patched.json()) as {members: Array<{value: string}>}).members).toEqual([]);
		expect(await repository.getEffectiveGroups(userId)).toEqual(new Set());
	});
});
