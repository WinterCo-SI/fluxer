// SPDX-License-Identifier: AGPL-3.0-or-later

import {Endpoints} from '@app/features/app/constants/Endpoints';
import styles from '@app/features/guild/components/modals/guild_tabs/GuildSsoTab.module.css';
import Permission from '@app/features/permissions/state/Permission';
import {http} from '@app/features/platform/transport/RestTransport';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import type {GuildSsoConfigResponse} from '@fluxer/schema/src/domains/guild/GuildSsoSchemas';
import {Trans} from '@lingui/react/macro';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useEffect, useState} from 'react';

function formatRoleMappings(config: GuildSsoConfigResponse): string {
	return config.role_mappings.map((mapping) => `${mapping.group} = ${mapping.role_id}`).join('\n');
}

function parseRoleMappings(text: string): Array<{group: string; role_id: string}> {
	const mappings: Array<{group: string; role_id: string}> = [];
	for (const rawLine of text.split('\n')) {
		const line = rawLine.trim();
		if (!line) continue;
		const separator = line.lastIndexOf('=');
		if (separator <= 0) continue;
		const group = line.slice(0, separator).trim();
		const roleId = line.slice(separator + 1).trim();
		if (group && /^\d+$/.test(roleId)) mappings.push({group, role_id: roleId});
	}
	return mappings;
}

function parseGroupList(text: string): Array<string> {
	return [
		...new Set(
			text
				.split(/[\n,]/)
				.map((value) => value.trim())
				.filter(Boolean),
		),
	];
}

const GuildSsoTab: React.FC<{guildId: string}> = observer(({guildId}) => {
	const [config, setConfig] = useState<GuildSsoConfigResponse | null>(null);
	const [roleMappingsText, setRoleMappingsText] = useState('');
	const [joinRequiredText, setJoinRequiredText] = useState('');
	const [autoJoinText, setAutoJoinText] = useState('');
	const [status, setStatus] = useState('');
	const [saving, setSaving] = useState(false);
	const canManageRoles = Permission.can(Permissions.MANAGE_ROLES, {guildId});
	const canManageGuild = Permission.can(Permissions.MANAGE_GUILD, {guildId});

	const applyConfig = useCallback((next: GuildSsoConfigResponse) => {
		setConfig(next);
		setRoleMappingsText(formatRoleMappings(next));
		setJoinRequiredText(next.join_required_groups.join('\n'));
		setAutoJoinText(next.auto_join_groups.join('\n'));
	}, []);

	useEffect(() => {
		let cancelled = false;
		void http
			.get<GuildSsoConfigResponse>(Endpoints.GUILD_SSO_CONFIG(guildId))
			.then((response) => {
				if (!cancelled) applyConfig(response.body);
			})
			.catch(() => {
				if (!cancelled) setStatus('Could not load SSO access settings.');
			});
		return () => {
			cancelled = true;
		};
	}, [guildId, applyConfig]);

	const handleSave = useCallback(async () => {
		if (!config) return;
		setSaving(true);
		setStatus('');
		try {
			const body: Record<string, unknown> = {};
			if (canManageRoles) body['role_mappings'] = parseRoleMappings(roleMappingsText);
			if (canManageGuild) {
				body['join_required_groups'] = parseGroupList(joinRequiredText);
				body['auto_join_groups'] = parseGroupList(autoJoinText);
			}
			const response = await http.patch<GuildSsoConfigResponse>(Endpoints.GUILD_SSO_CONFIG(guildId), {body});
			applyConfig(response.body);
			setStatus('Saved.');
		} catch {
			setStatus('Could not save SSO access settings.');
		} finally {
			setSaving(false);
		}
	}, [config, canManageRoles, canManageGuild, roleMappingsText, joinRequiredText, autoJoinText, guildId, applyConfig]);

	if (!config) {
		return (
			<div className={styles.container}>
				<p className={styles.description}>{status || <Trans>Loading SSO access settings…</Trans>}</p>
			</div>
		);
	}

	return (
		<div className={styles.container}>
			<p className={styles.description}>
				<Trans>
					Bind roles and join rules to SSO groups. Group names must match what your identity provider sends.
				</Trans>
			</p>
			<div className={styles.section}>
				<h3 className={styles.heading}>
					<Trans>Roles from SSO groups</Trans>
				</h3>
				<p className={styles.description}>
					<Trans>
						One mapping per line: group name, an equals sign, then the role ID. Members get each mapped role while they
						are in the group, and lose it when they leave. Requires Manage Roles.
					</Trans>
				</p>
				<textarea
					className={styles.textarea}
					value={roleMappingsText}
					onChange={(event) => setRoleMappingsText(event.target.value)}
					disabled={!canManageRoles}
					placeholder={'staff = 1400000000000000001'}
				/>
			</div>
			<div className={styles.section}>
				<h3 className={styles.heading}>
					<Trans>Join rules from SSO groups</Trans>
				</h3>
				<p className={styles.description}>
					<Trans>
						Requires Manage Community. One group name per line. Allowed groups restricts who can join through invites;
						auto-join groups are added to the community automatically at sign-in.
					</Trans>
				</p>
				<label className={styles.description} htmlFor="guild-sso-join-required">
					<Trans>Allowed groups</Trans>
				</label>
				<textarea
					id="guild-sso-join-required"
					className={styles.textarea}
					value={joinRequiredText}
					onChange={(event) => setJoinRequiredText(event.target.value)}
					disabled={!canManageGuild}
				/>
				<label className={styles.description} htmlFor="guild-sso-auto-join">
					<Trans>Auto-join groups</Trans>
				</label>
				<textarea
					id="guild-sso-auto-join"
					className={styles.textarea}
					value={autoJoinText}
					onChange={(event) => setAutoJoinText(event.target.value)}
					disabled={!canManageGuild}
				/>
			</div>
			<div className={styles.actions}>
				<button
					type="button"
					className={styles.button}
					onClick={() => void handleSave()}
					disabled={saving || (!canManageRoles && !canManageGuild)}
				>
					<Trans>Save</Trans>
				</button>
				{status && <span className={styles.status}>{status}</span>}
			</div>
		</div>
	);
});

export default GuildSsoTab;
