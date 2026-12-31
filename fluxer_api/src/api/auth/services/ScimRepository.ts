// SPDX-License-Identifier: AGPL-3.0-or-later

import {deleteOneOrMany, fetchMany, fetchOne, upsertOne} from '@app/api/database/CassandraQueryExecution';
import type {
	ScimGroupByExternalIdRow,
	ScimGroupByNameRow,
	ScimGroupIndexRow,
	ScimGroupRow,
	ScimUserByExternalIdRow,
	ScimUserIndexRow,
	ScimUserRow,
} from '@app/api/database/types/SsoTypes';
import {getKVClient} from '@app/api/middleware/ServiceRegistry';
import {
	ScimGroups,
	ScimGroupsByDisplayName,
	ScimGroupsByExternalId,
	ScimGroupsByName,
	ScimUsers,
	ScimUsersByExternalId,
	ScimUsersByUserName,
} from '@app/api/Tables';

// All groups share one name-ordered partition; tens of thousands of small rows fit it fine.
const GROUPS_BY_NAME_BUCKET = 'groups';
// Sorts after every character a group name uses, so `< prefix + END` bounds a prefix search.
const PREFIX_END = '\uffff';
const BACKFILL_BATCH = 64;
const GROUPS_BY_NAME_BACKFILLED_KEY = 'scim:groups_by_name:backfilled';

const USERS_PARTITION = 'users';
const GROUPS_PARTITION = 'groups';

const GET_USER_QUERY = ScimUsers.select({
	where: [ScimUsers.where.eq('partition'), ScimUsers.where.eq('id')],
	limit: 1,
});
const LIST_USERS_QUERY = ScimUsers.select({where: ScimUsers.where.eq('partition')});
const FIND_USER_BY_USER_NAME_QUERY = ScimUsersByUserName.select({
	where: ScimUsersByUserName.where.eq('user_name_lower'),
});
const FIND_USER_BY_EXTERNAL_ID_QUERY = ScimUsersByExternalId.select({
	where: ScimUsersByExternalId.where.eq('external_id'),
});
const GET_GROUP_QUERY = ScimGroups.select({
	where: [ScimGroups.where.eq('partition'), ScimGroups.where.eq('id')],
	limit: 1,
});
const LIST_GROUPS_QUERY = ScimGroups.select({where: ScimGroups.where.eq('partition')});
const FIND_GROUP_BY_DISPLAY_NAME_QUERY = ScimGroupsByDisplayName.select({
	where: ScimGroupsByDisplayName.where.eq('display_name_lower'),
});
const FIND_GROUP_BY_EXTERNAL_ID_QUERY = ScimGroupsByExternalId.select({
	where: ScimGroupsByExternalId.where.eq('external_id'),
});

export class ScimRepository {
	async findUserById(id: string): Promise<ScimUserRow | null> {
		return fetchOne<ScimUserRow>(GET_USER_QUERY.bind({partition: USERS_PARTITION, id}));
	}

	async findUserByUserName(userName: string): Promise<ScimUserRow | null> {
		const rows = await fetchMany<ScimUserIndexRow>(
			FIND_USER_BY_USER_NAME_QUERY.bind({user_name_lower: userName.toLowerCase()}),
		);
		for (const row of rows) {
			const user = await this.findUserById(row.id);
			if (user) return user;
		}
		return null;
	}

	async findUserByExternalId(externalId: string): Promise<ScimUserRow | null> {
		const rows = await fetchMany<ScimUserByExternalIdRow>(
			FIND_USER_BY_EXTERNAL_ID_QUERY.bind({external_id: externalId}),
		);
		for (const row of rows) {
			const user = await this.findUserById(row.id);
			if (user) return user;
		}
		return null;
	}

	async listUsers(): Promise<Array<ScimUserRow>> {
		return fetchMany<ScimUserRow>(LIST_USERS_QUERY.bind({partition: USERS_PARTITION}));
	}

	async upsertUser(row: ScimUserRow): Promise<void> {
		const previous = await this.findUserById(row.id);
		if (previous) {
			if (previous.user_name_lower !== row.user_name_lower) {
				await deleteOneOrMany(
					ScimUsersByUserName.deleteByPk({user_name_lower: previous.user_name_lower, id: previous.id}),
				);
			}
			if (previous.external_id && previous.external_id !== row.external_id) {
				await deleteOneOrMany(ScimUsersByExternalId.deleteByPk({external_id: previous.external_id, id: previous.id}));
			}
		}
		await upsertOne(ScimUsers.insert({...row, partition: USERS_PARTITION}));
		await upsertOne(ScimUsersByUserName.insert({user_name_lower: row.user_name_lower, id: row.id}));
		if (row.external_id) {
			await upsertOne(ScimUsersByExternalId.insert({external_id: row.external_id, id: row.id}));
		}
	}

	async deleteUser(id: string): Promise<void> {
		const previous = await this.findUserById(id);
		if (!previous) return;
		await deleteOneOrMany(ScimUsers.deleteByPk({partition: USERS_PARTITION, id}));
		await deleteOneOrMany(ScimUsersByUserName.deleteByPk({user_name_lower: previous.user_name_lower, id}));
		if (previous.external_id) {
			await deleteOneOrMany(ScimUsersByExternalId.deleteByPk({external_id: previous.external_id, id}));
		}
	}

	async findGroupById(id: string): Promise<ScimGroupRow | null> {
		return fetchOne<ScimGroupRow>(GET_GROUP_QUERY.bind({partition: GROUPS_PARTITION, id}));
	}

	async findGroupByDisplayName(displayName: string): Promise<ScimGroupRow | null> {
		const rows = await fetchMany<ScimGroupIndexRow>(
			FIND_GROUP_BY_DISPLAY_NAME_QUERY.bind({display_name_lower: displayName.toLowerCase()}),
		);
		for (const row of rows) {
			const group = await this.findGroupById(row.id);
			if (group) return group;
		}
		return null;
	}

	async findGroupByExternalId(externalId: string): Promise<ScimGroupRow | null> {
		const rows = await fetchMany<ScimGroupByExternalIdRow>(
			FIND_GROUP_BY_EXTERNAL_ID_QUERY.bind({external_id: externalId}),
		);
		for (const row of rows) {
			const group = await this.findGroupById(row.id);
			if (group) return group;
		}
		return null;
	}

	async listGroups(): Promise<Array<ScimGroupRow>> {
		return fetchMany<ScimGroupRow>(LIST_GROUPS_QUERY.bind({partition: GROUPS_PARTITION}));
	}

	/**
	 * One page of groups whose lowercase name starts with `prefix`, ordered by name, reading only that page
	 * from the name index. `after` is the lowercase name the previous page ended on.
	 */
	async listGroupPage(prefix: string, after: string | null, limit: number): Promise<Array<ScimGroupByNameRow>> {
		const bounds = after
			? [ScimGroupsByName.where.gt('display_name_lower', 'from_name')]
			: [ScimGroupsByName.where.gte('display_name_lower', 'from_name')];
		const query = ScimGroupsByName.select({
			where: [
				ScimGroupsByName.where.eq('bucket'),
				...bounds,
				ScimGroupsByName.where.lt('display_name_lower', 'to_name'),
			],
			limit,
		});
		return fetchMany<ScimGroupByNameRow>(
			query.bind({
				bucket: GROUPS_BY_NAME_BUCKET,
				from_name: after && after >= prefix ? after : prefix,
				to_name: `${prefix}${PREFIX_END}`,
			}),
		);
	}

	/**
	 * One page of groups whose lowercase name contains `needle`, ordered by name, answered by the trigram
	 * index on the name. `after` is the lowercase name the previous page ended on.
	 */
	async searchGroupPage(needle: string, after: string | null, limit: number): Promise<Array<ScimGroupByNameRow>> {
		const query = ScimGroupsByName.select({
			where: [
				ScimGroupsByName.where.eq('bucket'),
				ScimGroupsByName.where.contains('display_name_lower', 'needle'),
				...(after ? [ScimGroupsByName.where.gt('display_name_lower', 'from_name')] : []),
			],
			limit,
		});
		return fetchMany<ScimGroupByNameRow>(
			query.bind({
				bucket: GROUPS_BY_NAME_BUCKET,
				needle,
				...(after ? {from_name: after} : {}),
			}),
		);
	}

	/**
	 * Fills the name index from scim_groups once, for groups SCIM pushed before the index existed; a KV marker
	 * records that it ran. Returns how many groups were indexed.
	 */
	async backfillGroupNameIndex(): Promise<number> {
		const kv = getKVClient();
		if ((await kv.get(GROUPS_BY_NAME_BACKFILLED_KEY)) !== null) return 0;
		const groups = await this.listGroups();
		for (let start = 0; start < groups.length; start += BACKFILL_BATCH) {
			await Promise.all(
				groups.slice(start, start + BACKFILL_BATCH).map((row) =>
					upsertOne(
						ScimGroupsByName.insert({
							bucket: GROUPS_BY_NAME_BUCKET,
							display_name_lower: row.display_name_lower,
							id: row.id,
							display_name: row.display_name,
							member_count: row.members?.size ?? 0,
						}),
					),
				),
			);
		}
		await kv.set(GROUPS_BY_NAME_BACKFILLED_KEY, '1');
		return groups.length;
	}

	async upsertGroup(row: ScimGroupRow): Promise<void> {
		const previous = await this.findGroupById(row.id);
		if (previous) {
			if (previous.display_name_lower !== row.display_name_lower) {
				await deleteOneOrMany(
					ScimGroupsByDisplayName.deleteByPk({
						display_name_lower: previous.display_name_lower,
						id: previous.id,
					}),
				);
				await deleteOneOrMany(
					ScimGroupsByName.deleteByPk({
						bucket: GROUPS_BY_NAME_BUCKET,
						display_name_lower: previous.display_name_lower,
						id: previous.id,
					}),
				);
			}
			if (previous.external_id && previous.external_id !== row.external_id) {
				await deleteOneOrMany(ScimGroupsByExternalId.deleteByPk({external_id: previous.external_id, id: previous.id}));
			}
		}
		await upsertOne(ScimGroups.insert({...row, partition: GROUPS_PARTITION}));
		await upsertOne(ScimGroupsByDisplayName.insert({display_name_lower: row.display_name_lower, id: row.id}));
		await upsertOne(
			ScimGroupsByName.insert({
				bucket: GROUPS_BY_NAME_BUCKET,
				display_name_lower: row.display_name_lower,
				id: row.id,
				display_name: row.display_name,
				member_count: row.members?.size ?? 0,
			}),
		);
		if (row.external_id) {
			await upsertOne(ScimGroupsByExternalId.insert({external_id: row.external_id, id: row.id}));
		}
	}

	async deleteGroup(id: string): Promise<void> {
		const previous = await this.findGroupById(id);
		if (!previous) return;
		await deleteOneOrMany(ScimGroups.deleteByPk({partition: GROUPS_PARTITION, id}));
		await deleteOneOrMany(ScimGroupsByDisplayName.deleteByPk({display_name_lower: previous.display_name_lower, id}));
		await deleteOneOrMany(
			ScimGroupsByName.deleteByPk({
				bucket: GROUPS_BY_NAME_BUCKET,
				display_name_lower: previous.display_name_lower,
				id,
			}),
		);
		if (previous.external_id) {
			await deleteOneOrMany(ScimGroupsByExternalId.deleteByPk({external_id: previous.external_id, id}));
		}
	}
}
