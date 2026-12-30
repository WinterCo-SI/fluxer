// SPDX-License-Identifier: AGPL-3.0-or-later

import {SsoGroupRepository} from '@app/api/auth/services/SsoGroupRepository';
import {Config} from '@app/api/Config';
import type {User} from '@app/api/models/User';
import {filterKnownAdminACLs} from '@fluxer/constants/src/AdminACLs';

const ssoGroupRepository = new SsoGroupRepository();

export async function effectiveAdminAcls(user: User): Promise<Set<string>> {
	const bindings = Config.admin.groupAcls;
	if (Object.keys(bindings).length === 0) return user.acls;
	const groups = await ssoGroupRepository.getEffectiveGroups(user.id);
	const acls = new Set(user.acls);
	for (const [group, granted] of Object.entries(bindings)) {
		if (!groups.has(group)) continue;
		for (const acl of filterKnownAdminACLs(granted)) acls.add(acl);
	}
	return acls;
}
