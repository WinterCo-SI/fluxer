// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomUUID, timingSafeEqual} from 'node:crypto';
import {revokeAllAuthSessions} from '@app/api/auth/AuthSessionRevocation';
import {ScimRepository} from '@app/api/auth/services/ScimRepository';
import {SsoGroupRepository} from '@app/api/auth/services/SsoGroupRepository';
import type {UserID} from '@app/api/BrandedTypes';
import type {ScimGroupRow, ScimUserRow} from '@app/api/database/types/SsoTypes';
import type {UserRow} from '@app/api/database/types/UserTypes';
import {hashScimToken, type InstanceSsoConfig} from '@app/api/instance/InstanceConfigRepository';
import {Logger} from '@app/api/Logger';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {getInstanceConfigRepository} from '@app/api/middleware/ServiceSingletons';
import type {User} from '@app/api/models/User';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp, HonoEnv} from '@app/api/types/HonoEnv';
import {dispatchUserUpdate} from '@app/api/user/UserMappers';
import {UserFlags} from '@fluxer/constants/src/UserConstants';
import type {Context} from 'hono';

const USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST_RESPONSE_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
const PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const SCIM_CONTENT_TYPE = 'application/scim+json';
const SCIM_PARTITION_USERS = 'users';
const SCIM_PARTITION_GROUPS = 'groups';
const PERMANENT_SUSPENSION_UNTIL = new Date('9999-12-31T23:59:59.000Z');

const scimRepository = new ScimRepository();
const ssoGroupRepository = new SsoGroupRepository();

interface ScimFilter {
	attribute: 'username' | 'externalid' | 'displayname';
	value: string;
}

function scimError(ctx: Context<HonoEnv>, status: number, detail: string, scimType?: string) {
	return ctx.json(
		{
			schemas: [ERROR_SCHEMA],
			status: String(status),
			detail,
			...(scimType ? {scimType} : {}),
		},
		status as 400,
		{'Content-Type': SCIM_CONTENT_TYPE},
	);
}

function scimJson(ctx: Context<HonoEnv>, body: unknown, status: number = 200, headers: Record<string, string> = {}) {
	return ctx.json(body, status as 200, {'Content-Type': SCIM_CONTENT_TYPE, ...headers});
}

function scimBaseUrl(ctx: Context<HonoEnv>): string {
	const api = ctx.get('apiContext').services.config.endpoints.apiPublic.replace(/\/+$/, '');
	return `${api}/scim/v2`;
}

function parseFilter(raw: string | undefined): ScimFilter | null | 'invalid' {
	if (!raw) return null;
	const match = raw.match(/^\s*(userName|externalId|displayName)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i);
	if (!match) return 'invalid';
	const attribute = match[1].toLowerCase() as ScimFilter['attribute'];
	const value = match[2].replace(/\\(["\\])/g, '$1');
	return {attribute, value};
}

function parseMemberIds(value: unknown): Array<string> {
	if (!Array.isArray(value)) return [];
	const ids: Array<string> = [];
	for (const entry of value) {
		if (typeof entry === 'string') ids.push(entry);
		else if (
			typeof entry === 'object' &&
			entry !== null &&
			typeof (entry as Record<string, unknown>).value === 'string'
		) {
			ids.push((entry as Record<string, unknown>).value as string);
		}
	}
	return [...new Set(ids)];
}

function parseStringArray(value: unknown): Array<string> {
	if (typeof value === 'string') return [value];
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === 'string');
}

function readJsonObject(raw: unknown): Record<string, unknown> | null {
	return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function readScimEmail(body: Record<string, unknown>): string | null {
	const emails = body['emails'];
	if (!Array.isArray(emails)) return null;
	const primary = emails.find(
		(entry) => typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).primary === true,
	);
	const chosen = primary ?? emails[0];
	if (typeof chosen === 'object' && chosen !== null) {
		const value = (chosen as Record<string, unknown>).value;
		if (typeof value === 'string' && value.trim()) return value.trim();
	}
	return null;
}

function readScimDisplayName(body: Record<string, unknown>): string | null {
	if (typeof body['displayName'] === 'string' && body['displayName'].trim()) return body['displayName'].trim();
	const name = readJsonObject(body['name']);
	if (name) {
		if (typeof name['formatted'] === 'string' && name['formatted'].trim()) return name['formatted'].trim();
		const parts = [name['givenName'], name['familyName']].filter((part): part is string => typeof part === 'string');
		if (parts.length > 0) return parts.join(' ').trim();
	}
	return null;
}

function toUserResource(ctx: Context<HonoEnv>, row: ScimUserRow) {
	return {
		schemas: [USER_SCHEMA],
		id: row.id,
		...(row.external_id ? {externalId: row.external_id} : {}),
		userName: row.user_name,
		...(row.display_name ? {displayName: row.display_name, name: {formatted: row.display_name}} : {}),
		...(row.email ? {emails: [{value: row.email, type: 'work', primary: true}]} : {}),
		active: row.active,
		meta: {
			resourceType: 'User',
			location: `${scimBaseUrl(ctx)}/Users/${encodeURIComponent(row.id)}`,
		},
	};
}

function toGroupResource(ctx: Context<HonoEnv>, row: ScimGroupRow) {
	return {
		schemas: [GROUP_SCHEMA],
		id: row.id,
		displayName: row.display_name,
		...(row.external_id ? {externalId: row.external_id} : {}),
		members: Array.from(row.members ?? []).map((value) => ({value})),
		meta: {
			resourceType: 'Group',
			location: `${scimBaseUrl(ctx)}/Groups/${encodeURIComponent(row.id)}`,
		},
	};
}

function paginate<T>(items: Array<T>, startIndexRaw: string | undefined, countRaw: string | undefined) {
	const startIndex = Math.max(1, Number.parseInt(startIndexRaw ?? '1', 10) || 1);
	const requestedCount = Number.parseInt(countRaw ?? '100', 10) || 100;
	const count = Math.max(1, Math.min(requestedCount, 1000));
	return {
		startIndex,
		totalResults: items.length,
		page: items.slice(startIndex - 1, startIndex - 1 + count),
	};
}

function listResponse<T>(ctx: Context<HonoEnv>, items: Array<T>, startIndexRaw?: string, countRaw?: string) {
	const {startIndex, totalResults, page} = paginate(items, startIndexRaw, countRaw);
	return scimJson(ctx, {
		schemas: [LIST_RESPONSE_SCHEMA],
		totalResults,
		startIndex,
		itemsPerPage: page.length,
		Resources: page,
	});
}

async function authenticateScim(ctx: Context<HonoEnv>): Promise<{config: InstanceSsoConfig} | Response> {
	const config = await getInstanceConfigRepository().getSsoConfig({includeSecret: true});
	if (!config.scimEnabled || !config.scimTokenHash) {
		return scimError(ctx, 404, 'SCIM is not enabled.');
	}
	const header = ctx.req.header('authorization') ?? '';
	const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
	const actual = hashScimToken(token);
	const expected = config.scimTokenHash;
	if (!token || actual.length !== expected.length || !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))) {
		return scimError(ctx, 401, 'Invalid SCIM bearer token.', 'invalidCredentials');
	}
	return {config};
}

async function setUserActive(ctx: Context<HonoEnv>, user: User, active: boolean): Promise<User> {
	const users = ctx.get('apiContext').services.users;
	const updated = await users.patchUpsert(
		user.id,
		active
			? {flags: user.flags & ~UserFlags.DISABLED, temp_banned_until: null}
			: {flags: user.flags | UserFlags.DISABLED, temp_banned_until: PERMANENT_SUSPENSION_UNTIL},
		user.toRow(),
	);
	if (!active) {
		const {users: sessionUsers, gateway: sessionGateway} = ctx.get('apiContext').services;
		await revokeAllAuthSessions({users: sessionUsers, gateway: sessionGateway}, user.id).catch((error: unknown) => {
			Logger.warn({error, user_id: user.id.toString()}, 'Failed to revoke SCIM-deactivated user sessions');
		});
	}
	await dispatchUserUpdate(ctx.get('gatewayService'), updated);
	return updated;
}

async function applyScimGroupChange(
	ctx: Context<HonoEnv>,
	change: {
		oldName: string | null;
		newName: string | null;
		beforeMembers: Set<string>;
		afterMembers: Set<string>;
	},
): Promise<void> {
	const affected = new Set([...change.beforeMembers, ...change.afterMembers]);
	const ssoService = ctx.get('ssoService');
	const requestCache = ctx.get('requestCache');
	for (const scimUserId of affected) {
		const row = await scimRepository.findUserById(scimUserId);
		if (!row) continue;
		const beforeGroups = await ssoGroupRepository.getEffectiveGroups(row.user_id);
		const current = await ssoGroupRepository.getUserGroups(row.user_id);
		const next = new Set(current.scimGroups);
		if (change.oldName && change.beforeMembers.has(scimUserId)) next.delete(change.oldName);
		if (change.newName && change.afterMembers.has(scimUserId)) next.add(change.newName);
		await ssoGroupRepository.setScimGroups(row.user_id, next);
		await ssoService.syncStoredGroupsForUser(row.user_id, requestCache, beforeGroups);
	}
}

function readScimUserName(body: Record<string, unknown>): string | null {
	const userName = body['userName'];
	return typeof userName === 'string' && userName.trim() ? userName.trim() : null;
}

function readScimExternalId(body: Record<string, unknown>): string | null {
	const externalId = body['externalId'];
	return typeof externalId === 'string' && externalId.trim() ? externalId.trim() : null;
}

async function applyUserBodyToRow(
	ctx: Context<HonoEnv>,
	row: ScimUserRow,
	body: Record<string, unknown>,
): Promise<ScimUserRow | Response> {
	const userName = readScimUserName(body);
	if (!userName) return scimError(ctx, 400, 'userName is required.', 'invalidValue');
	const externalId = readScimExternalId(body);
	const email = readScimEmail(body);
	const displayName = readScimDisplayName(body);
	const active = typeof body['active'] === 'boolean' ? body['active'] : row.active;
	const existingByName = await scimRepository.findUserByUserName(userName);
	if (existingByName && existingByName.id !== row.id) {
		return scimError(ctx, 409, 'A user with this userName already exists.', 'uniqueness');
	}
	if (externalId) {
		const existingByExternalId = await scimRepository.findUserByExternalId(externalId);
		if (existingByExternalId && existingByExternalId.id !== row.id) {
			return scimError(ctx, 409, 'A user with this externalId already exists.', 'uniqueness');
		}
	}
	const users = ctx.get('apiContext').services.users;
	const user = await users.findUnique(row.user_id);
	if (user) {
		const patch: Partial<UserRow> = {};
		if (email && email !== user.email) patch.email = email;
		if (displayName && displayName !== user.globalName) patch.global_name = displayName;
		if (Object.keys(patch).length > 0) {
			const updated = await users.patchUpsert(user.id, patch, user.toRow());
			await dispatchUserUpdate(ctx.get('gatewayService'), updated);
		}
		if (active !== row.active) {
			await setUserActive(ctx, user, active);
		}
	}
	const next: ScimUserRow = {
		...row,
		user_name: userName,
		user_name_lower: userName.toLowerCase(),
		external_id: externalId,
		display_name: displayName,
		active,
		email: email ?? row.email,
	};
	await scimRepository.upsertUser(next);
	return next;
}

function readGroupMembers(body: Record<string, unknown>): Set<string> {
	return new Set(parseMemberIds(body['members']));
}

function readGroupDisplayName(body: Record<string, unknown>): string | null {
	const displayName = body['displayName'];
	return typeof displayName === 'string' && displayName.trim() ? displayName.trim() : null;
}

function scimUserFromRequest(id: string, userId: UserID, body: Record<string, unknown>): ScimUserRow {
	const userName = readScimUserName(body) ?? '';
	const externalId = readScimExternalId(body);
	return {
		partition: SCIM_PARTITION_USERS,
		id,
		user_id: userId,
		user_name: userName,
		user_name_lower: userName.toLowerCase(),
		external_id: externalId,
		display_name: readScimDisplayName(body),
		active: typeof body['active'] === 'boolean' ? body['active'] : true,
		email: readScimEmail(body),
	};
}

async function createUser(ctx: Context<HonoEnv>, body: Record<string, unknown>): Promise<Response> {
	const userName = readScimUserName(body);
	if (!userName) return scimError(ctx, 400, 'userName is required.', 'invalidValue');
	const externalId = readScimExternalId(body);
	if (await scimRepository.findUserByUserName(userName)) {
		return scimError(ctx, 409, 'A user with this userName already exists.', 'uniqueness');
	}
	if (externalId && (await scimRepository.findUserByExternalId(externalId))) {
		return scimError(ctx, 409, 'A user with this externalId already exists.', 'uniqueness');
	}
	let resolved: {user: User; created: boolean};
	try {
		resolved = await ctx.get('ssoService').resolveScimUser({
			userName,
			externalId,
			email: readScimEmail(body),
			displayName: readScimDisplayName(body),
		});
	} catch (error) {
		Logger.warn({error}, 'SCIM user provisioning failed');
		return scimError(ctx, 400, error instanceof Error ? error.message : 'Could not provision user.');
	}
	const row = scimUserFromRequest(resolved.user.id.toString(), resolved.user.id, body);
	const active = typeof body['active'] === 'boolean' ? body['active'] : true;
	row.active = active;
	if (!active) {
		await setUserActive(ctx, resolved.user, false);
	} else if ((resolved.user.flags & UserFlags.DISABLED) !== 0n || resolved.user.tempBannedUntil) {
		await setUserActive(ctx, resolved.user, true);
	}
	await scimRepository.upsertUser(row);
	const location = `${scimBaseUrl(ctx)}/Users/${encodeURIComponent(row.id)}`;
	return scimJson(ctx, toUserResource(ctx, row), 201, {Location: location});
}

function readPatchOperations(body: Record<string, unknown>): Array<Record<string, unknown>> | null {
	if (body['schemas'] !== undefined) {
		const schemas = parseStringArray(body['schemas']);
		if (!schemas.includes(PATCH_SCHEMA)) return null;
	}
	const operations = body['Operations'];
	if (!Array.isArray(operations)) return null;
	return operations.filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null);
}

export function ScimController(app: HonoApp) {
	app.use('/scim/v2/*', async (ctx, next) => {
		const auth = await authenticateScim(ctx);
		if (auth instanceof Response) return auth;
		await next();
		return;
	});

	app.get('/scim/v2/ServiceProviderConfig', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), (ctx) =>
		scimJson(ctx, {
			schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
			patch: {supported: true},
			bulk: {supported: false, maxOperations: 0, maxPayloadSize: 0},
			filter: {supported: true, maxResults: 1000},
			changePassword: {supported: false},
			sort: {supported: false},
			etag: {supported: false},
			authenticationSchemes: [
				{
					type: 'oauthbearertoken',
					name: 'Bearer token',
					description: 'Static provisioning token',
					primary: true,
				},
			],
		}),
	);
	app.get('/scim/v2/ResourceTypes', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), (ctx) =>
		scimJson(ctx, {
			schemas: [LIST_RESPONSE_SCHEMA],
			totalResults: 2,
			Resources: [
				{
					schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
					id: 'User',
					name: 'User',
					endpoint: '/Users',
					schema: USER_SCHEMA,
				},
				{
					schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
					id: 'Group',
					name: 'Group',
					endpoint: '/Groups',
					schema: GROUP_SCHEMA,
				},
			],
		}),
	);
	app.get('/scim/v2/Schemas', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), (ctx) =>
		scimJson(ctx, {
			schemas: [LIST_RESPONSE_SCHEMA],
			totalResults: 2,
			Resources: [
				{schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], id: USER_SCHEMA, name: 'User', attributes: []},
				{schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'], id: GROUP_SCHEMA, name: 'Group', attributes: []},
			],
		}),
	);

	app.get('/scim/v2/Users', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const filter = parseFilter(ctx.req.query('filter'));
		if (filter === 'invalid') return scimError(ctx, 400, 'Unsupported filter.', 'invalidFilter');
		if (filter?.attribute === 'username') {
			const row = await scimRepository.findUserByUserName(filter.value);
			return listResponse(ctx, row ? [toUserResource(ctx, row)] : [], '1', '1000');
		}
		if (filter?.attribute === 'externalid') {
			const row = await scimRepository.findUserByExternalId(filter.value);
			return listResponse(ctx, row ? [toUserResource(ctx, row)] : [], '1', '1000');
		}
		if (filter) return scimError(ctx, 400, 'Unsupported filter.', 'invalidFilter');
		const rows = await scimRepository.listUsers();
		return listResponse(
			ctx,
			rows.map((row) => toUserResource(ctx, row)),
			ctx.req.query('startIndex'),
			ctx.req.query('count'),
		);
	});
	app.get('/scim/v2/Users/:id', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const row = await scimRepository.findUserById(ctx.req.param('id'));
		if (!row) return scimError(ctx, 404, 'User not found.');
		return scimJson(ctx, toUserResource(ctx, row));
	});
	app.post('/scim/v2/Users', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		let body: unknown;
		try {
			body = await ctx.req.json();
		} catch {
			return scimError(ctx, 400, 'Invalid JSON body.');
		}
		const record = readJsonObject(body);
		if (!record) return scimError(ctx, 400, 'Invalid JSON body.');
		return createUser(ctx, record);
	});
	app.put('/scim/v2/Users/:id', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const row = await scimRepository.findUserById(ctx.req.param('id'));
		if (!row) return scimError(ctx, 404, 'User not found.');
		const record = readJsonObject(await ctx.req.json().catch(() => null));
		if (!record) return scimError(ctx, 400, 'Invalid JSON body.');
		const result = await applyUserBodyToRow(ctx, row, record);
		if (result instanceof Response) return result;
		return scimJson(ctx, toUserResource(ctx, result));
	});
	app.patch('/scim/v2/Users/:id', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const row = await scimRepository.findUserById(ctx.req.param('id'));
		if (!row) return scimError(ctx, 404, 'User not found.');
		const record = readJsonObject(await ctx.req.json().catch(() => null));
		if (!record) return scimError(ctx, 400, 'Invalid JSON body.');
		const operations = readPatchOperations(record);
		if (!operations) return scimError(ctx, 400, 'Invalid PATCH body.', 'invalidSyntax');
		const next: ScimUserRow = {...row};
		for (const operation of operations) {
			const op = typeof operation['op'] === 'string' ? operation['op'].toLowerCase() : '';
			const path = typeof operation['path'] === 'string' ? operation['path'].toLowerCase() : '';
			const value = operation['value'];
			if (op === 'replace' || op === 'add') {
				if (path === 'active' || (!path && typeof value === 'object' && value !== null && 'active' in value)) {
					const active = path === 'active' ? value : (value as Record<string, unknown>)['active'];
					if (typeof active === 'boolean') next.active = active;
				} else if (path === 'displayname' && typeof value === 'string') {
					next.display_name = value;
				} else if (path === 'username' && typeof value === 'string') {
					next.user_name = value;
					next.user_name_lower = value.toLowerCase();
				} else if (path === 'externalid' && typeof value === 'string') {
					next.external_id = value;
				} else if (path === 'emails' && Array.isArray(value)) {
					next.email = readScimEmail({emails: value});
				}
			} else if (op === 'remove' && path === 'active') {
				next.active = false;
			}
		}
		const body: Record<string, unknown> = {
			userName: next.user_name,
			externalId: next.external_id,
			displayName: next.display_name,
			emails: next.email ? [{value: next.email, primary: true}] : [],
			active: next.active,
		};
		const result = await applyUserBodyToRow(ctx, row, body);
		if (result instanceof Response) return result;
		return scimJson(ctx, toUserResource(ctx, result));
	});
	app.delete('/scim/v2/Users/:id', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const row = await scimRepository.findUserById(ctx.req.param('id'));
		if (!row) return ctx.body(null, 204);
		const user = await ctx.get('apiContext').services.users.findUnique(row.user_id);
		if (user) await setUserActive(ctx, user, false);
		await scimRepository.deleteUser(row.id);
		return ctx.body(null, 204);
	});

	app.get('/scim/v2/Groups', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const filter = parseFilter(ctx.req.query('filter'));
		if (filter === 'invalid') return scimError(ctx, 400, 'Unsupported filter.', 'invalidFilter');
		if (filter?.attribute === 'displayname') {
			const row = await scimRepository.findGroupByDisplayName(filter.value);
			return listResponse(ctx, row ? [toGroupResource(ctx, row)] : [], '1', '1000');
		}
		if (filter?.attribute === 'externalid') {
			const row = await scimRepository.findGroupByExternalId(filter.value);
			return listResponse(ctx, row ? [toGroupResource(ctx, row)] : [], '1', '1000');
		}
		if (filter) return scimError(ctx, 400, 'Unsupported filter.', 'invalidFilter');
		const rows = await scimRepository.listGroups();
		return listResponse(
			ctx,
			rows.map((row) => toGroupResource(ctx, row)),
			ctx.req.query('startIndex'),
			ctx.req.query('count'),
		);
	});
	app.get('/scim/v2/Groups/:id', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const row = await scimRepository.findGroupById(ctx.req.param('id'));
		if (!row) return scimError(ctx, 404, 'Group not found.');
		return scimJson(ctx, toGroupResource(ctx, row));
	});
	app.post('/scim/v2/Groups', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const record = readJsonObject(await ctx.req.json().catch(() => null));
		if (!record) return scimError(ctx, 400, 'Invalid JSON body.');
		const displayName = readGroupDisplayName(record);
		if (!displayName) return scimError(ctx, 400, 'displayName is required.', 'invalidValue');
		const externalId = readScimExternalId(record);
		if (await scimRepository.findGroupByDisplayName(displayName)) {
			return scimError(ctx, 409, 'A group with this displayName already exists.', 'uniqueness');
		}
		if (externalId && (await scimRepository.findGroupByExternalId(externalId))) {
			return scimError(ctx, 409, 'A group with this externalId already exists.', 'uniqueness');
		}
		const members = readGroupMembers(record);
		const row: ScimGroupRow = {
			partition: SCIM_PARTITION_GROUPS,
			id: randomUUID(),
			display_name: displayName,
			display_name_lower: displayName.toLowerCase(),
			external_id: externalId,
			members,
		};
		await scimRepository.upsertGroup(row);
		await applyScimGroupChange(ctx, {
			oldName: null,
			newName: displayName,
			beforeMembers: new Set(),
			afterMembers: members,
		});
		return scimJson(ctx, toGroupResource(ctx, row), 201, {
			Location: `${scimBaseUrl(ctx)}/Groups/${encodeURIComponent(row.id)}`,
		});
	});
	const replaceGroup = async (ctx: Context<HonoEnv>, previous: ScimGroupRow, record: Record<string, unknown>) => {
		const displayName = readGroupDisplayName(record);
		if (!displayName) return scimError(ctx, 400, 'displayName is required.', 'invalidValue');
		const externalId = readScimExternalId(record);
		const duplicateName = await scimRepository.findGroupByDisplayName(displayName);
		if (duplicateName && duplicateName.id !== previous.id) {
			return scimError(ctx, 409, 'A group with this displayName already exists.', 'uniqueness');
		}
		if (externalId) {
			const duplicateExternal = await scimRepository.findGroupByExternalId(externalId);
			if (duplicateExternal && duplicateExternal.id !== previous.id) {
				return scimError(ctx, 409, 'A group with this externalId already exists.', 'uniqueness');
			}
		}
		const nextMembers = readGroupMembers(record);
		const next: ScimGroupRow = {
			...previous,
			display_name: displayName,
			display_name_lower: displayName.toLowerCase(),
			external_id: externalId,
			members: nextMembers,
		};
		await scimRepository.upsertGroup(next);
		await applyScimGroupChange(ctx, {
			oldName: previous.display_name,
			newName: displayName,
			beforeMembers: new Set(previous.members ?? []),
			afterMembers: nextMembers,
		});
		return scimJson(ctx, toGroupResource(ctx, next));
	};
	app.put('/scim/v2/Groups/:id', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const previous = await scimRepository.findGroupById(ctx.req.param('id'));
		if (!previous) return scimError(ctx, 404, 'Group not found.');
		const record = readJsonObject(await ctx.req.json().catch(() => null));
		if (!record) return scimError(ctx, 400, 'Invalid JSON body.');
		return replaceGroup(ctx, previous, record);
	});
	app.patch('/scim/v2/Groups/:id', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const previous = await scimRepository.findGroupById(ctx.req.param('id'));
		if (!previous) return scimError(ctx, 404, 'Group not found.');
		const record = readJsonObject(await ctx.req.json().catch(() => null));
		if (!record) return scimError(ctx, 400, 'Invalid JSON body.');
		const operations = readPatchOperations(record);
		if (!operations) return scimError(ctx, 400, 'Invalid PATCH body.', 'invalidSyntax');
		let displayName = previous.display_name;
		const members = new Set(previous.members ?? []);
		for (const operation of operations) {
			const op = typeof operation['op'] === 'string' ? operation['op'].toLowerCase() : '';
			const path = typeof operation['path'] === 'string' ? operation['path'] : '';
			const pathLower = path.toLowerCase();
			const value = operation['value'];
			if (pathLower === 'displayname' && typeof value === 'string' && value.trim()) {
				displayName = value.trim();
				continue;
			}
			if (pathLower.startsWith('members[value eq')) {
				const match = path.match(/members\[value\s+eq\s+"((?:[^"\\]|\\.)*)"\]/i);
				const memberId = match?.[1]?.replace(/\\(["\\])/g, '$1');
				if (memberId && op === 'remove') members.delete(memberId);
				continue;
			}
			if (pathLower === 'members' || pathLower === '') {
				const ids = parseMemberIds(value);
				if (op === 'replace') {
					members.clear();
					for (const id of ids) members.add(id);
				} else if (op === 'add') {
					for (const id of ids) members.add(id);
				} else if (op === 'remove') {
					for (const id of ids) members.delete(id);
				}
			}
		}
		return replaceGroup(ctx, previous, {
			displayName,
			externalId: previous.external_id,
			members: Array.from(members).map((value) => ({value})),
		});
	});
	app.delete('/scim/v2/Groups/:id', RateLimitMiddleware(RateLimitConfigs.AUTH_SSO_START), async (ctx) => {
		const previous = await scimRepository.findGroupById(ctx.req.param('id'));
		if (!previous) return ctx.body(null, 204);
		await applyScimGroupChange(ctx, {
			oldName: previous.display_name,
			newName: null,
			beforeMembers: new Set(previous.members ?? []),
			afterMembers: new Set(),
		});
		await scimRepository.deleteGroup(previous.id);
		return ctx.body(null, 204);
	});
}
