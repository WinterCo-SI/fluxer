// SPDX-License-Identifier: AGPL-3.0-or-later

import {ScimRepository} from '@app/api/auth/services/ScimRepository';
import {type GuildSsoConfig, SsoGroupRepository} from '@app/api/auth/services/SsoGroupRepository';
import {
	createGuildID,
	createRoleID,
	type GuildID,
	guildIdToRoleId,
	type RoleID,
	type UserID,
} from '@app/api/BrandedTypes';
import type {ScimGroupByNameRow} from '@app/api/database/types/SsoTypes';
import {Logger} from '@app/api/Logger';
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {createRequestCache} from '@app/api/middleware/RequestCacheMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {getGatewayService} from '@app/api/middleware/ServiceRegistry';
import {getGuildRepository} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp, HonoEnv} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {UnknownGuildRoleError} from '@fluxer/errors/src/domains/guild/UnknownGuildRoleError';
import {GuildIdParam, GuildIdRoleIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {
	GUILD_SSO_ROLE_MAPPINGS_MAX,
	GuildRoleSsoGroupsResponse,
	GuildRoleSsoGroupsUpdateRequest,
	GuildSsoConfigResponse,
	GuildSsoConfigUpdateRequest,
	type GuildSsoGroup,
	GuildSsoGroupsQuery,
	GuildSsoGroupsResponse,
} from '@fluxer/schema/src/domains/guild/GuildSsoSchemas';
import type {Context} from 'hono';

// A name search reads the index in batches up to this many rows per request, then returns a cursor to continue.
const SEARCH_SCAN_BATCH = 2000;
const SEARCH_SCAN_BUDGET = 20_000;

const ssoGroupRepository = new SsoGroupRepository();
const scimRepository = new ScimRepository();

function dedupeStrings(values: Array<string>): Array<string> {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function toResponse(config: GuildSsoConfig): GuildSsoConfigResponse {
	return {
		role_mappings: config.roleMappings.map(({group, roleId}) => ({group, role_id: roleId})),
		join_required_groups: config.joinRequiredGroups,
		auto_join_groups: config.autoJoinGroups,
	};
}

function groupsOfRole(config: GuildSsoConfig, roleId: RoleID): Array<string> {
	const key = roleId.toString();
	return [...new Set(config.roleMappings.filter((mapping) => mapping.roleId === key).map(({group}) => group))].sort();
}

async function requireAnySsoPermission(ctx: Context<HonoEnv>, guildId: GuildID): Promise<void> {
	const {hasPermission} = await ctx.get('guildService').getGuildAuthenticated({userId: ctx.get('user').id, guildId});
	if (!(await hasPermission(Permissions.MANAGE_ROLES)) && !(await hasPermission(Permissions.MANAGE_GUILD))) {
		throw new MissingPermissionsError();
	}
}

async function requireRole(
	ctx: Context<HonoEnv>,
	guildId: GuildID,
	roleId: RoleID,
	{manage}: {manage: boolean},
): Promise<void> {
	const userId = ctx.get('user').id;
	const {guildData, checkPermission} = await ctx.get('guildService').getGuildAuthenticated({userId, guildId});
	await checkPermission(Permissions.MANAGE_ROLES);
	const role = await getGuildRepository().getRole(roleId, guildId);
	if (!role || role.id === guildIdToRoleId(guildId)) throw new UnknownGuildRoleError();
	if (!manage) return;
	if (role.isManaged) {
		throw InputValidationError.create('role_id', 'Roles managed by a bot cannot be bound to SSO groups');
	}
	const isOwner = guildData.owner_id === userId.toString();
	if (!isOwner && !(await getGatewayService().canManageRole({guildId, userId, roleId}))) {
		throw new MissingPermissionsError();
	}
}

async function guildMembersInScimGroups(guildId: GuildID, groups: Iterable<string>): Promise<Set<UserID>> {
	const userIds = new Set<UserID>();
	for (const group of groups) {
		const scimGroup = await scimRepository.findGroupByDisplayName(group);
		for (const scimUserId of scimGroup?.members ?? []) {
			const scimUser = await scimRepository.findUserById(scimUserId);
			if (!scimUser || userIds.has(scimUser.user_id)) continue;
			if (await getGuildRepository().getMember(guildId, scimUser.user_id)) userIds.add(scimUser.user_id);
		}
	}
	return userIds;
}

export function GuildSsoController(app: HonoApp) {
	app.get(
		'/guilds/:guild_id/sso-config',
		RateLimitMiddleware(RateLimitConfigs.GUILD_GET),
		LoginRequired,
		Validator('param', GuildIdParam),
		OpenAPI({
			operationId: 'get_guild_sso_config',
			summary: 'Get guild SSO group configuration',
			responseSchema: GuildSsoConfigResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
			description: 'Returns the SSO group mappings and join rules of the guild. Requires MANAGE_ROLES or MANAGE_GUILD.',
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			await requireAnySsoPermission(ctx, guildId);
			return ctx.json(toResponse(await ssoGroupRepository.getGuildConfig(guildId)));
		},
	);
	app.patch(
		'/guilds/:guild_id/sso-config',
		RateLimitMiddleware(RateLimitConfigs.GUILD_UPDATE),
		LoginRequired,
		Validator('param', GuildIdParam),
		Validator('json', GuildSsoConfigUpdateRequest),
		OpenAPI({
			operationId: 'update_guild_sso_config',
			summary: 'Update guild SSO join rules',
			responseSchema: GuildSsoConfigResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
			description:
				'Updates which SSO groups may join the guild and which are added automatically. Requires MANAGE_GUILD. Role mappings are set per role.',
		}),
		async (ctx) => {
			const userId = ctx.get('user').id;
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const data = ctx.req.valid('json');
			const {checkPermission} = await ctx.get('guildService').getGuildAuthenticated({userId, guildId});
			await checkPermission(Permissions.MANAGE_GUILD);
			const current = await ssoGroupRepository.getGuildConfig(guildId);
			const saved = await ssoGroupRepository.setGuildConfig(guildId, {
				roleMappings: current.roleMappings,
				joinRequiredGroups:
					data.join_required_groups !== undefined
						? dedupeStrings(data.join_required_groups)
						: current.joinRequiredGroups,
				autoJoinGroups:
					data.auto_join_groups !== undefined ? dedupeStrings(data.auto_join_groups) : current.autoJoinGroups,
			});
			return ctx.json(toResponse(saved));
		},
	);
	app.get(
		'/guilds/:guild_id/sso-groups',
		RateLimitMiddleware(RateLimitConfigs.GUILD_GET),
		LoginRequired,
		Validator('param', GuildIdParam),
		Validator('query', GuildSsoGroupsQuery),
		OpenAPI({
			operationId: 'list_guild_sso_groups',
			summary: 'List pickable SSO groups',
			responseSchema: GuildSsoGroupsResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
			description:
				'Lists one page of the SSO groups the identity provider pushed through SCIM with their member counts, sorted by name. The first page also lists group names this guild uses that SCIM never pushed. Filter by a case-insensitive substring of the name with q and page with after. A search that has not filled a page after reading a bounded number of groups returns next_after so the client can continue. Requires MANAGE_ROLES or MANAGE_GUILD.',
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			await requireAnySsoPermission(ctx, guildId);
			const {q, after, limit} = ctx.req.valid('query');
			const needle = (q ?? '').toLowerCase();
			// One extra row tells whether another page follows. A search matches anywhere in the name, which the
			// name index can't seek to, so it walks the index in name order for a bounded number of rows and hands
			// back a cursor when that budget runs out before the page fills.
			const rows: Array<ScimGroupByNameRow> = [];
			let searchCursor: string | null = after ?? null;
			let searchExhausted = false;
			if (needle === '') {
				rows.push(...(await scimRepository.listGroupPage('', searchCursor, limit + 1)));
			} else {
				for (let scanned = 0; rows.length <= limit && scanned < SEARCH_SCAN_BUDGET; scanned += SEARCH_SCAN_BATCH) {
					const batch = await scimRepository.listGroupPage('', searchCursor, SEARCH_SCAN_BATCH);
					for (const row of batch) {
						if (row.display_name_lower.includes(needle)) rows.push(row);
						if (rows.length > limit) break;
					}
					if (rows.length > limit) break;
					if (batch.length < SEARCH_SCAN_BATCH) {
						searchExhausted = true;
						break;
					}
					searchCursor = batch[batch.length - 1]!.display_name_lower;
				}
			}
			const page = rows.slice(0, limit);
			const groups: Array<GuildSsoGroup> = page.map((row) => ({
				name: row.display_name,
				member_count: row.member_count,
				source: 'scim',
			}));
			if (!after) {
				// Names the guild uses that SCIM never pushed lead the first page.
				const config = await ssoGroupRepository.getGuildConfig(guildId);
				const names = new Set([
					...config.roleMappings.map(({group}) => group),
					...config.joinRequiredGroups,
					...config.autoJoinGroups,
				]);
				const configured: Array<GuildSsoGroup> = [];
				for (const name of names) {
					if (!name.toLowerCase().includes(needle)) continue;
					if (await scimRepository.findGroupByDisplayName(name)) continue;
					configured.push({name, member_count: null, source: 'configured'});
				}
				groups.unshift(...configured.sort((a, b) => a.name.localeCompare(b.name)));
			}
			let nextAfter: string | null = null;
			if (rows.length > limit) nextAfter = page.at(-1)?.display_name_lower ?? null;
			else if (needle !== '' && !searchExhausted) nextAfter = searchCursor;
			return ctx.json({groups, next_after: nextAfter});
		},
	);
	app.get(
		'/guilds/:guild_id/roles/:role_id/sso-groups',
		RateLimitMiddleware(RateLimitConfigs.GUILD_GET),
		LoginRequired,
		Validator('param', GuildIdRoleIdParam),
		OpenAPI({
			operationId: 'get_guild_role_sso_groups',
			summary: 'Get SSO groups bound to a role',
			responseSchema: GuildRoleSsoGroupsResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
			description: 'Returns the SSO groups whose members get the role. Requires MANAGE_ROLES.',
		}),
		async (ctx) => {
			const params = ctx.req.valid('param');
			const guildId = createGuildID(params.guild_id);
			const roleId = createRoleID(params.role_id);
			await requireRole(ctx, guildId, roleId, {manage: false});
			return ctx.json({groups: groupsOfRole(await ssoGroupRepository.getGuildConfig(guildId), roleId)});
		},
	);
	app.put(
		'/guilds/:guild_id/roles/:role_id/sso-groups',
		RateLimitMiddleware(RateLimitConfigs.GUILD_ROLE_UPDATE),
		LoginRequired,
		Validator('param', GuildIdRoleIdParam),
		Validator('json', GuildRoleSsoGroupsUpdateRequest),
		OpenAPI({
			operationId: 'update_guild_role_sso_groups',
			summary: 'Set SSO groups bound to a role',
			responseSchema: GuildRoleSsoGroupsResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
			description:
				'Replaces the SSO groups whose members get the role. Members of newly bound groups that SCIM already pushed get the role right away; others at their next SSO sign-in. Requires MANAGE_ROLES and a highest role above the target role, unless the user owns the guild.',
		}),
		async (ctx) => {
			const params = ctx.req.valid('param');
			const guildId = createGuildID(params.guild_id);
			const roleId = createRoleID(params.role_id);
			await requireRole(ctx, guildId, roleId, {manage: true});
			const groups = dedupeStrings(ctx.req.valid('json').groups);
			const current = await ssoGroupRepository.getGuildConfig(guildId);
			const previous = new Set(groupsOfRole(current, roleId));
			const key = roleId.toString();
			const roleMappings = [
				...current.roleMappings.filter((mapping) => mapping.roleId !== key),
				...groups.map((group) => ({group, roleId: key})),
			];
			if (roleMappings.length > GUILD_SSO_ROLE_MAPPINGS_MAX) {
				throw InputValidationError.create(
					'groups',
					`A community can bind at most ${GUILD_SSO_ROLE_MAPPINGS_MAX} SSO group and role pairs`,
				);
			}
			const saved = await ssoGroupRepository.setGuildConfig(guildId, {...current, roleMappings});
			const addedGroups = groups.filter((group) => !previous.has(group));
			if (addedGroups.length > 0) {
				// Granting the role to every member of a large group takes a while, so the save
				// returns first and the members get the role in the background.
				const ssoService = ctx.get('ssoService');
				void (async () => {
					const requestCache = createRequestCache();
					for (const userId of await guildMembersInScimGroups(guildId, addedGroups)) {
						await ssoService.syncStoredGroupsForUser(userId, requestCache).catch((error: unknown) => {
							Logger.warn(
								{error, user_id: userId.toString(), guild_id: guildId.toString()},
								'Failed to apply SSO role',
							);
						});
					}
				})().catch((error: unknown) => {
					Logger.warn({error, guild_id: guildId.toString()}, 'Failed to apply SSO role binding');
				});
			}
			return ctx.json({groups: groupsOfRole(saved, roleId)});
		},
	);
}
