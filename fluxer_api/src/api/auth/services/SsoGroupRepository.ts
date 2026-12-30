// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID, UserID} from '@app/api/BrandedTypes';
import {deleteOneOrMany, fetchMany, fetchOne, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {GuildSsoConfigRow, SsoUserGroupsRow} from '@app/api/database/types/SsoTypes';
import {Logger} from '@app/api/Logger';
import {GuildSsoConfigs, GuildSsoGroupIndex, SsoUserGroups} from '@app/api/Tables';

export interface GuildSsoRoleMapping {
	group: string;
	roleId: string;
}

export interface GuildSsoConfig {
	roleMappings: Array<GuildSsoRoleMapping>;
	joinRequiredGroups: Array<string>;
	autoJoinGroups: Array<string>;
}

export const EMPTY_GUILD_SSO_CONFIG: GuildSsoConfig = {
	roleMappings: [],
	joinRequiredGroups: [],
	autoJoinGroups: [],
};

function parseRoleMappings(raw: string | null | undefined): Array<GuildSsoRoleMapping> {
	if (!raw) return [];
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		Logger.warn('Ignoring unreadable stored guild SSO role mappings');
		return [];
	}
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry): Array<GuildSsoRoleMapping> => {
		if (typeof entry !== 'object' || entry === null) return [];
		const {group, role_id: roleId} = entry as Record<string, unknown>;
		return typeof group === 'string' && group.length > 0 && typeof roleId === 'string' && /^\d{1,20}$/.test(roleId)
			? [{group, roleId}]
			: [];
	});
}

function formatRoleMappings(mappings: Array<GuildSsoRoleMapping>): string {
	return JSON.stringify(mappings.map(({group, roleId}) => ({group, role_id: roleId})));
}

function allGroupsOf(config: GuildSsoConfig): Set<string> {
	return new Set([
		...config.roleMappings.map((mapping) => mapping.group),
		...config.joinRequiredGroups,
		...config.autoJoinGroups,
	]);
}

export function normalizeGuildSsoConfig(row: GuildSsoConfigRow | null): GuildSsoConfig {
	if (!row) return EMPTY_GUILD_SSO_CONFIG;
	return {
		roleMappings: parseRoleMappings(row.role_mappings),
		joinRequiredGroups: Array.from(row.join_required_groups ?? []).sort(),
		autoJoinGroups: Array.from(row.auto_join_groups ?? []).sort(),
	};
}

const GET_USER_GROUPS_QUERY = SsoUserGroups.select({
	where: SsoUserGroups.where.eq('user_id'),
	limit: 1,
});

export class SsoGroupRepository {
	async getUserGroups(userId: UserID): Promise<{claimGroups: Set<string>; scimGroups: Set<string>}> {
		const row = await fetchOne<SsoUserGroupsRow>(GET_USER_GROUPS_QUERY.bind({user_id: userId}));
		return {
			claimGroups: new Set(row?.claim_groups ?? []),
			scimGroups: new Set(row?.scim_groups ?? []),
		};
	}

	async getEffectiveGroups(userId: UserID): Promise<Set<string>> {
		const {claimGroups, scimGroups} = await this.getUserGroups(userId);
		return new Set([...claimGroups, ...scimGroups]);
	}

	async setClaimGroups(userId: UserID, groups: Iterable<string>): Promise<void> {
		const current = await this.getUserGroups(userId);
		await upsertOne(
			SsoUserGroups.insert({
				user_id: userId,
				claim_groups: new Set(groups),
				scim_groups: current.scimGroups,
			}),
		);
	}

	async setScimGroups(userId: UserID, groups: Iterable<string>): Promise<void> {
		const current = await this.getUserGroups(userId);
		await upsertOne(
			SsoUserGroups.insert({
				user_id: userId,
				claim_groups: current.claimGroups,
				scim_groups: new Set(groups),
			}),
		);
	}

	async getGuildConfig(guildId: GuildID): Promise<GuildSsoConfig> {
		const row = await fetchOne<GuildSsoConfigRow>(
			GuildSsoConfigs.select({where: GuildSsoConfigs.where.eq('guild_id'), limit: 1}).bind({guild_id: guildId}),
		);
		return normalizeGuildSsoConfig(row);
	}

	async setGuildConfig(guildId: GuildID, config: GuildSsoConfig): Promise<GuildSsoConfig> {
		const previous = await this.getGuildConfig(guildId);
		const next: GuildSsoConfig = {
			roleMappings: config.roleMappings,
			joinRequiredGroups: [...new Set(config.joinRequiredGroups)].sort(),
			autoJoinGroups: [...new Set(config.autoJoinGroups)].sort(),
		};
		await upsertOne(
			GuildSsoConfigs.insert({
				guild_id: guildId,
				role_mappings: formatRoleMappings(next.roleMappings),
				join_required_groups: new Set(next.joinRequiredGroups),
				auto_join_groups: new Set(next.autoJoinGroups),
			}),
		);
		const oldGroups = allGroupsOf(previous);
		const newGroups = allGroupsOf(next);
		for (const group of oldGroups) {
			if (newGroups.has(group)) continue;
			await deleteOneOrMany(GuildSsoGroupIndex.deleteByPk({group_name: group, guild_id: guildId}));
		}
		for (const group of newGroups) {
			if (oldGroups.has(group)) continue;
			await upsertOne(GuildSsoGroupIndex.insert({group_name: group, guild_id: guildId}));
		}
		return next;
	}

	async findGuildIdsForGroups(groups: Iterable<string>): Promise<Set<GuildID>> {
		const guildIds = new Set<GuildID>();
		for (const group of groups) {
			const rows = await fetchMany<{guild_id: GuildID}>(
				GuildSsoGroupIndex.select({where: GuildSsoGroupIndex.where.eq('group_name')}).bind({group_name: group}),
			);
			for (const row of rows) {
				guildIds.add(row.guild_id);
			}
		}
		return guildIds;
	}
}
