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
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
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
				'Lists one page of the SSO groups the identity provider pushed through SCIM with their member counts, plus group names this guild already uses. Filter with q and page with limit and offset. Requires MANAGE_ROLES or MANAGE_GUILD.',
		}),
		async (ctx) => {
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			await requireAnySsoPermission(ctx, guildId);
			const {q, limit, offset} = ctx.req.valid('query');
			const summaries = await scimRepository.listGroupSummaries();
			const known = new Set(summaries.map((group) => group.name));
			const config = await ssoGroupRepository.getGuildConfig(guildId);
			const configured = new Map<string, GuildSsoGroup>();
			const toScim = (group: {name: string; memberCount: number}): GuildSsoGroup => ({
				name: group.name,
				member_count: group.memberCount,
				source: 'scim',
			});
			for (const name of [
				...config.roleMappings.map(({group}) => group),
				...config.joinRequiredGroups,
				...config.autoJoinGroups,
			]) {
				if (!known.has(name)) configured.set(name, {name, member_count: null, source: 'configured'});
			}
			const needle = q.toLowerCase();
			const matching = needle ? summaries.filter((group) => group.name.toLowerCase().includes(needle)) : summaries;
			const extra = [...configured.values()].filter((group) => group.name.toLowerCase().includes(needle));
			const page =
				extra.length === 0
					? matching.slice(offset, offset + limit).map(toScim)
					: [...matching.map(toScim), ...extra]
							.sort((a, b) => a.name.localeCompare(b.name))
							.slice(offset, offset + limit);
			return ctx.json({
				groups: page,
				total: matching.length + extra.length,
				scim_total: summaries.length,
			});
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
			const ssoService = ctx.get('ssoService');
			for (const userId of await guildMembersInScimGroups(guildId, addedGroups)) {
				await ssoService.syncStoredGroupsForUser(userId, ctx.get('requestCache'));
			}
			return ctx.json({groups: groupsOfRole(saved, roleId)});
		},
	);
}
