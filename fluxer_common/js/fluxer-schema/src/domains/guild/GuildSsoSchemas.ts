// SPDX-License-Identifier: AGPL-3.0-or-later

import {SnowflakeStringType} from '@fluxer/schema/src/primitives/SchemaPrimitives';
import {z} from 'zod';

const SsoGroupNameSchema = z.string().trim().min(1).max(256);

export const GuildSsoRoleMappingSchema = z.object({
	group: SsoGroupNameSchema.describe('SSO group name as the identity provider sends it'),
	role_id: SnowflakeStringType.describe('Role in this community granted while the member is in the group'),
});

export const GUILD_SSO_ROLE_GROUPS_MAX = 50;
export const GUILD_SSO_ROLE_MAPPINGS_MAX = 500;

export const GuildSsoConfigResponse = z.object({
	role_mappings: z
		.array(GuildSsoRoleMappingSchema)
		.max(GUILD_SSO_ROLE_MAPPINGS_MAX)
		.describe('Roles granted to members whose SSO groups match, synced at every SSO sign-in or SCIM group change'),
	join_required_groups: z
		.array(SsoGroupNameSchema)
		.max(100)
		.describe('SSO groups allowed to join this community. Empty allows anyone with an invite'),
	auto_join_groups: z
		.array(SsoGroupNameSchema)
		.max(100)
		.describe('SSO groups whose members are added to this community automatically'),
});

export type GuildSsoConfigResponse = z.infer<typeof GuildSsoConfigResponse>;

export const GuildSsoConfigUpdateRequest = z
	.object({
		join_required_groups: z.array(SsoGroupNameSchema).max(100).optional(),
		auto_join_groups: z.array(SsoGroupNameSchema).max(100).optional(),
	})
	.describe(
		'Only the fields sent are changed. Needs MANAGE_GUILD. Role mappings are set per role through the role SSO groups endpoint',
	);

export type GuildSsoConfigUpdateRequest = z.infer<typeof GuildSsoConfigUpdateRequest>;

export const GuildSsoGroupSchema = z.object({
	name: SsoGroupNameSchema.describe('SSO group name as the identity provider sends it'),
	member_count: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.describe('Members the identity provider pushed through SCIM, or null when the group is only known by name'),
	source: z
		.enum(['scim', 'configured'])
		.describe(
			'scim when the identity provider pushed the group through SCIM; configured when only this community uses the name',
		),
});

export type GuildSsoGroup = z.infer<typeof GuildSsoGroupSchema>;

export const GuildSsoGroupsQuery = z.object({
	q: z.string().trim().max(256).optional().default('').describe('Only groups whose name contains this text'),
	limit: z.coerce.number().int().min(1).max(100).optional().default(50).describe('Number of groups to return'),
	offset: z.coerce.number().int().min(0).optional().default(0).describe('Pagination offset'),
});

export type GuildSsoGroupsQuery = z.infer<typeof GuildSsoGroupsQuery>;

export const GuildSsoGroupsResponse = z.object({
	groups: z.array(GuildSsoGroupSchema).describe('One page of SSO groups that can be picked, sorted by name'),
	total: z.number().int().nonnegative().describe('Groups matching the query, across all pages'),
	scim_total: z.number().int().nonnegative().describe('Groups the identity provider pushed through SCIM'),
});

export type GuildSsoGroupsResponse = z.infer<typeof GuildSsoGroupsResponse>;

export const GuildRoleSsoGroupsResponse = z.object({
	groups: z
		.array(SsoGroupNameSchema)
		.max(GUILD_SSO_ROLE_GROUPS_MAX)
		.describe('Members in any of these SSO groups get the role, and lose it when they leave every group'),
});

export type GuildRoleSsoGroupsResponse = z.infer<typeof GuildRoleSsoGroupsResponse>;

export const GuildRoleSsoGroupsUpdateRequest = z
	.object({
		groups: z.array(SsoGroupNameSchema).max(GUILD_SSO_ROLE_GROUPS_MAX),
	})
	.describe('Replaces the SSO groups bound to the role. Needs MANAGE_ROLES and a role above the target role');

export type GuildRoleSsoGroupsUpdateRequest = z.infer<typeof GuildRoleSsoGroupsUpdateRequest>;
