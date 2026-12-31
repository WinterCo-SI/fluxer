// SPDX-License-Identifier: AGPL-3.0-or-later

import type {GuildID, UserID} from '@app/api/BrandedTypes';

export interface SsoUserGroupsRow {
	user_id: UserID;
	claim_groups: Set<string> | null;
	scim_groups: Set<string> | null;
}

export const SSO_USER_GROUPS_COLUMNS = ['user_id', 'claim_groups', 'scim_groups'] as const satisfies ReadonlyArray<
	keyof SsoUserGroupsRow
>;

export interface ScimUserRow {
	partition: string;
	id: string;
	user_id: UserID;
	user_name: string;
	user_name_lower: string;
	external_id: string | null;
	display_name: string | null;
	active: boolean;
	email: string | null;
}

export const SCIM_USER_COLUMNS = [
	'partition',
	'id',
	'user_id',
	'user_name',
	'user_name_lower',
	'external_id',
	'display_name',
	'active',
	'email',
] as const satisfies ReadonlyArray<keyof ScimUserRow>;

export interface ScimUserIndexRow {
	user_name_lower: string;
	id: string;
}

export const SCIM_USER_BY_USER_NAME_COLUMNS = ['user_name_lower', 'id'] as const satisfies ReadonlyArray<
	keyof ScimUserIndexRow
>;

export interface ScimUserByExternalIdRow {
	external_id: string;
	id: string;
}

export const SCIM_USER_BY_EXTERNAL_ID_COLUMNS = ['external_id', 'id'] as const satisfies ReadonlyArray<
	keyof ScimUserByExternalIdRow
>;

export interface ScimGroupRow {
	partition: string;
	id: string;
	display_name: string;
	display_name_lower: string;
	external_id: string | null;
	members: Set<string> | null;
}

export const SCIM_GROUP_COLUMNS = [
	'partition',
	'id',
	'display_name',
	'display_name_lower',
	'external_id',
	'members',
] as const satisfies ReadonlyArray<keyof ScimGroupRow>;

export interface ScimGroupIndexRow {
	display_name_lower: string;
	id: string;
}

export const SCIM_GROUP_BY_DISPLAY_NAME_COLUMNS = ['display_name_lower', 'id'] as const satisfies ReadonlyArray<
	keyof ScimGroupIndexRow
>;

/** SCIM groups in one partition ordered by lowercase name, for paging and prefix search. */
export interface ScimGroupByNameRow {
	bucket: string;
	display_name_lower: string;
	id: string;
	display_name: string;
	member_count: number;
}

export const SCIM_GROUP_BY_NAME_COLUMNS = [
	'bucket',
	'display_name_lower',
	'id',
	'display_name',
	'member_count',
] as const satisfies ReadonlyArray<keyof ScimGroupByNameRow>;

export interface ScimGroupByExternalIdRow {
	external_id: string;
	id: string;
}

export const SCIM_GROUP_BY_EXTERNAL_ID_COLUMNS = ['external_id', 'id'] as const satisfies ReadonlyArray<
	keyof ScimGroupByExternalIdRow
>;

export interface GuildSsoConfigRow {
	guild_id: GuildID;
	role_mappings: string | null;
	join_required_groups: Set<string> | null;
	auto_join_groups: Set<string> | null;
}

export const GUILD_SSO_CONFIG_COLUMNS = [
	'guild_id',
	'role_mappings',
	'join_required_groups',
	'auto_join_groups',
] as const satisfies ReadonlyArray<keyof GuildSsoConfigRow>;

export interface GuildSsoGroupIndexRow {
	group_name: string;
	guild_id: GuildID;
}

export const GUILD_SSO_GROUP_INDEX_COLUMNS = ['group_name', 'guild_id'] as const satisfies ReadonlyArray<
	keyof GuildSsoGroupIndexRow
>;
