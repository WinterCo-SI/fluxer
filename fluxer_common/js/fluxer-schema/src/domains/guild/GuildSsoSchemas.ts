// SPDX-License-Identifier: AGPL-3.0-or-later

import {SnowflakeStringType} from '@fluxer/schema/src/primitives/SchemaPrimitives';
import {z} from 'zod';

const SsoGroupNameSchema = z.string().trim().min(1).max(256);

export const GuildSsoRoleMappingSchema = z.object({
	group: SsoGroupNameSchema.describe('SSO group name as the identity provider sends it'),
	role_id: SnowflakeStringType.describe('Role in this community granted while the member is in the group'),
});

export const GuildSsoConfigResponse = z.object({
	role_mappings: z
		.array(GuildSsoRoleMappingSchema)
		.max(100)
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
		role_mappings: z.array(GuildSsoRoleMappingSchema).max(100).optional(),
		join_required_groups: z.array(SsoGroupNameSchema).max(100).optional(),
		auto_join_groups: z.array(SsoGroupNameSchema).max(100).optional(),
	})
	.describe('Only the fields sent are changed. role_mappings needs MANAGE_ROLES; the join fields need MANAGE_GUILD');

export type GuildSsoConfigUpdateRequest = z.infer<typeof GuildSsoConfigUpdateRequest>;
