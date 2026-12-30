// SPDX-License-Identifier: AGPL-3.0-or-later

import {type GuildSsoConfig, SsoGroupRepository} from '@app/api/auth/services/SsoGroupRepository';
import {createGuildID} from '@app/api/BrandedTypes';
import {LoginRequired} from '@app/api/middleware/AuthMiddleware';
import {RateLimitMiddleware} from '@app/api/middleware/RateLimitMiddleware';
import {OpenAPI} from '@app/api/middleware/ResponseTypeMiddleware';
import {getGuildRepository} from '@app/api/middleware/ServiceSingletons';
import {RateLimitConfigs} from '@app/api/RateLimitConfig';
import type {HonoApp} from '@app/api/types/HonoEnv';
import {Validator} from '@app/api/Validator';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {InputValidationError} from '@fluxer/errors/src/domains/core/InputValidationError';
import {MissingPermissionsError} from '@fluxer/errors/src/domains/core/MissingPermissionsError';
import {GuildIdParam} from '@fluxer/schema/src/domains/common/CommonParamSchemas';
import {GuildSsoConfigResponse, GuildSsoConfigUpdateRequest} from '@fluxer/schema/src/domains/guild/GuildSsoSchemas';

const ssoGroupRepository = new SsoGroupRepository();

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
			const userId = ctx.get('user').id;
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const {hasPermission} = await ctx.get('guildService').getGuildAuthenticated({userId, guildId});
			if (!(await hasPermission(Permissions.MANAGE_ROLES)) && !(await hasPermission(Permissions.MANAGE_GUILD))) {
				throw new MissingPermissionsError();
			}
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
			summary: 'Update guild SSO group configuration',
			responseSchema: GuildSsoConfigResponse,
			statusCode: 200,
			security: ['botToken', 'bearerToken', 'sessionToken'],
			tags: ['Guilds'],
			description:
				'Updates the SSO group mappings and join rules of the guild. Role mappings need MANAGE_ROLES; join rules need MANAGE_GUILD.',
		}),
		async (ctx) => {
			const userId = ctx.get('user').id;
			const guildId = createGuildID(ctx.req.valid('param').guild_id);
			const data = ctx.req.valid('json');
			const {checkPermission} = await ctx.get('guildService').getGuildAuthenticated({userId, guildId});
			const current = await ssoGroupRepository.getGuildConfig(guildId);
			let roleMappings = current.roleMappings;
			if (data.role_mappings !== undefined) {
				await checkPermission(Permissions.MANAGE_ROLES);
				const roles = await getGuildRepository().listRoles(guildId);
				const roleIds = new Set(
					roles.map((role) => role.id.toString()).filter((roleId) => roleId !== guildId.toString()),
				);
				const seen = new Set<string>();
				roleMappings = [];
				for (const mapping of data.role_mappings) {
					if (!roleIds.has(mapping.role_id)) {
						throw InputValidationError.create(
							'role_mappings',
							`Role ${mapping.role_id} is the everyone role or not a role of this community`,
						);
					}
					const key = `${mapping.group}\0${mapping.role_id}`;
					if (seen.has(key)) continue;
					seen.add(key);
					roleMappings.push({group: mapping.group.trim(), roleId: mapping.role_id});
				}
			}
			let joinRequiredGroups = current.joinRequiredGroups;
			let autoJoinGroups = current.autoJoinGroups;
			if (data.join_required_groups !== undefined || data.auto_join_groups !== undefined) {
				await checkPermission(Permissions.MANAGE_GUILD);
				if (data.join_required_groups !== undefined) {
					joinRequiredGroups = dedupeStrings(data.join_required_groups);
				}
				if (data.auto_join_groups !== undefined) {
					autoJoinGroups = dedupeStrings(data.auto_join_groups);
				}
			}
			const saved = await ssoGroupRepository.setGuildConfig(guildId, {
				roleMappings,
				joinRequiredGroups,
				autoJoinGroups,
			});
			return ctx.json(toResponse(saved));
		},
	);
}
