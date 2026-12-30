// SPDX-License-Identifier: AGPL-3.0-or-later

import {
	getRoleSwatchColor,
	sortRolesByPosition,
} from '@app/features/app/components/dialogs/shared/PermissionComponents';
import {Endpoints} from '@app/features/app/constants/Endpoints';
import styles from '@app/features/guild/components/modals/guild_tabs/GuildSsoTab.module.css';
import {SsoGroupPicker, sameGroups, useSsoGroupCatalog} from '@app/features/guild/components/sso/SsoGroupPicker';
import Guilds from '@app/features/guild/state/Guilds';
import Permission from '@app/features/permissions/state/Permission';
import {http} from '@app/features/platform/transport/RestTransport';
import {Button} from '@app/features/ui/button/Button';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import type {GuildSsoConfigResponse} from '@fluxer/schema/src/domains/guild/GuildSsoSchemas';
import {msg} from '@lingui/core/macro';
import {Trans, useLingui} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useEffect, useState} from 'react';

const STAT_IDP_GROUPS = msg({
	message: 'Groups from your identity provider',
	comment: 'Label of the count of SSO groups the identity provider pushed through SCIM, in community SSO settings.',
});
const STAT_BOUND_ROLES = msg({
	message: 'Roles bound to SSO groups',
	comment: 'Label of the count of community roles bound to at least one SSO group. Shown as "3 / 12".',
});
const STAT_JOIN_RULES = msg({
	message: 'Groups in join rules',
	comment: 'Label of the count of distinct SSO groups used by the allowed and auto-join lists.',
});
const SAVED = msg({message: 'Saved.', comment: 'Status after community SSO join rules were saved.'});
const SAVE_FAILED = msg({
	message: "Couldn't save SSO access settings.",
	comment: 'Status when saving community SSO join rules fails.',
});
const LOAD_FAILED = msg({
	message: "Couldn't load SSO access settings.",
	comment: 'Error when community SSO settings fail to load.',
});
const UNKNOWN_ROLE = msg({
	message: 'Deleted role',
	comment: 'Shown in the SSO role binding overview for a binding whose role no longer exists.',
});

const GuildSsoTab: React.FC<{guildId: string}> = observer(({guildId}) => {
	const {i18n} = useLingui();
	const guild = Guilds.getGuild(guildId);
	const catalog = useSsoGroupCatalog(guildId);
	const [config, setConfig] = useState<GuildSsoConfigResponse | null>(null);
	const [joinRequired, setJoinRequired] = useState<Array<string>>([]);
	const [autoJoin, setAutoJoin] = useState<Array<string>>([]);
	const [loadFailed, setLoadFailed] = useState(false);
	const [status, setStatus] = useState('');
	const [saving, setSaving] = useState(false);
	const canManageGuild = Permission.can(Permissions.MANAGE_GUILD, {guildId});

	const applyConfig = useCallback((next: GuildSsoConfigResponse) => {
		setConfig(next);
		setJoinRequired(next.join_required_groups);
		setAutoJoin(next.auto_join_groups);
	}, []);

	useEffect(() => {
		let cancelled = false;
		void http
			.get<GuildSsoConfigResponse>(Endpoints.GUILD_SSO_CONFIG(guildId))
			.then((response) => {
				if (!cancelled) applyConfig(response.body);
			})
			.catch(() => {
				if (!cancelled) setLoadFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [guildId, applyConfig]);

	if (loadFailed || catalog.failed) {
		return (
			<div className={styles.container}>
				<p className={styles.description}>{i18n._(LOAD_FAILED)}</p>
			</div>
		);
	}
	if (!config || !catalog.groups || !guild) {
		return (
			<div className={styles.container}>
				<p className={styles.description}>
					<Trans>Loading SSO access settings…</Trans>
				</p>
			</div>
		);
	}

	const groupsByRole = new Map<string, Array<string>>();
	for (const {group, role_id: roleId} of config.role_mappings) {
		const groups = groupsByRole.get(roleId) ?? [];
		groups.push(group);
		groupsByRole.set(roleId, groups);
	}
	const assignableRoles = sortRolesByPosition(Object.values(guild.roles).filter((role) => !role.isEveryone));
	const boundRoles = assignableRoles.filter((role) => groupsByRole.has(role.id));
	const bindings = [
		...boundRoles.map((role) => ({roleId: role.id, name: role.name, color: getRoleSwatchColor(role)})),
		...[...groupsByRole.keys()]
			.filter((roleId) => !guild.roles[roleId])
			.map((roleId) => ({roleId, name: i18n._(UNKNOWN_ROLE), color: null})),
	];
	const scimGroupCount = catalog.groups.filter((group) => group.source === 'scim').length;
	const joinRuleGroupCount = new Set([...joinRequired, ...autoJoin]).size;
	const dirty =
		!sameGroups(joinRequired, config.join_required_groups) || !sameGroups(autoJoin, config.auto_join_groups);

	const handleSave = async () => {
		setSaving(true);
		setStatus('');
		try {
			const response = await http.patch<GuildSsoConfigResponse>(Endpoints.GUILD_SSO_CONFIG(guildId), {
				body: {join_required_groups: joinRequired, auto_join_groups: autoJoin},
			});
			applyConfig(response.body);
			setStatus(i18n._(SAVED));
		} catch {
			setStatus(i18n._(SAVE_FAILED));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className={styles.container}>
			<div className={styles.stats}>
				<div className={styles.stat}>
					<span className={styles.statValue}>{scimGroupCount}</span>
					<span className={styles.statLabel}>{i18n._(STAT_IDP_GROUPS)}</span>
				</div>
				<div className={styles.stat}>
					<span className={styles.statValue}>
						{boundRoles.length} / {assignableRoles.length}
					</span>
					<span className={styles.statLabel}>{i18n._(STAT_BOUND_ROLES)}</span>
				</div>
				<div className={styles.stat}>
					<span className={styles.statValue}>{joinRuleGroupCount}</span>
					<span className={styles.statLabel}>{i18n._(STAT_JOIN_RULES)}</span>
				</div>
			</div>

			<div className={styles.section}>
				<h3 className={styles.heading}>
					<Trans>Roles from SSO groups</Trans>
				</h3>
				<p className={styles.description}>
					<Trans>
						Bind groups to a role in Roles, on the role's SSO groups tab. Only members who can manage a role can change
						its groups.
					</Trans>
				</p>
				{bindings.length === 0 ? (
					<p className={styles.empty}>
						<Trans>No role is bound to an SSO group yet.</Trans>
					</p>
				) : (
					<ul className={styles.bindings}>
						{bindings.map(({roleId, name, color}) => (
							<li key={roleId} className={styles.binding}>
								<span className={styles.roleName}>
									{color && <span className={styles.roleDot} style={{backgroundColor: color}} aria-hidden={true} />}
									{name}
								</span>
								<span className={styles.chips}>
									{groupsByRole.get(roleId)?.map((group) => (
										<span key={group} className={styles.chip}>
											{group}
										</span>
									))}
								</span>
							</li>
						))}
					</ul>
				)}
			</div>

			<div className={styles.section}>
				<h3 className={styles.heading}>
					<Trans>Who can join</Trans>
				</h3>
				<p className={styles.description}>
					<Trans>
						Only members of the selected groups can join through invites. Leave empty to let anyone with an invite join.
						Requires Manage Community.
					</Trans>
				</p>
				<SsoGroupPicker
					catalog={catalog.groups}
					selected={joinRequired}
					onChange={setJoinRequired}
					disabled={!canManageGuild || saving}
				/>
			</div>

			<div className={styles.section}>
				<h3 className={styles.heading}>
					<Trans>Join automatically</Trans>
				</h3>
				<p className={styles.description}>
					<Trans>
						Members of the selected groups are added to this community at SSO sign-in or when SCIM adds them to the
						group. Requires Manage Community.
					</Trans>
				</p>
				<SsoGroupPicker
					catalog={catalog.groups}
					selected={autoJoin}
					onChange={setAutoJoin}
					disabled={!canManageGuild || saving}
				/>
			</div>

			{canManageGuild && (
				<div className={styles.actions}>
					<Button small={true} onClick={() => void handleSave()} disabled={!dirty} submitting={saving}>
						<Trans>Save join rules</Trans>
					</Button>
					<Button small={true} variant="secondary" onClick={() => applyConfig(config)} disabled={!dirty || saving}>
						<Trans>Reset</Trans>
					</Button>
					{status && <span className={styles.description}>{status}</span>}
				</div>
			)}
		</div>
	);
});

export default GuildSsoTab;
