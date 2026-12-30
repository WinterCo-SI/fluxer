// SPDX-License-Identifier: AGPL-3.0-or-later

import {Endpoints} from '@app/features/app/constants/Endpoints';
import styles from '@app/features/guild/components/sso/RoleSsoGroupsPanel.module.css';
import {SsoGroupPicker, sameGroups, useSsoGroupCatalog} from '@app/features/guild/components/sso/SsoGroupPicker';
import {http} from '@app/features/platform/transport/RestTransport';
import {Button} from '@app/features/ui/button/Button';
import type {GuildRoleSsoGroupsResponse} from '@fluxer/schema/src/domains/guild/GuildSsoSchemas';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {useEffect, useState} from 'react';

const DESCRIPTION = msg({
	message:
		'Members in any selected SSO group get this role, and lose it when they leave every selected group. Members already pushed through SCIM get it right away; others at their next SSO sign-in.',
	comment: 'Description at the top of the SSO groups section of the role editor.',
});
const READ_ONLY = msg({
	message: 'You can only change SSO groups of roles below your highest role.',
	comment: 'Notice in the SSO groups section of the role editor when the user cannot manage the role.',
});
const LOADING = msg({
	message: 'Loading SSO groups…',
	comment: 'Loading text of the SSO groups section of the role editor.',
});
const LOAD_FAILED = msg({
	message: "Couldn't load SSO groups.",
	comment: 'Error in the SSO groups section of the role editor when loading fails.',
});
const SAVE = msg({message: 'Save groups', comment: 'Button that saves the SSO groups bound to a role.'});
const RESET = msg({message: 'Reset', comment: 'Button that discards unsaved SSO group changes of a role.'});
const SAVED = msg({message: 'Saved.', comment: 'Status after the SSO groups of a role were saved.'});
const SAVE_FAILED = msg({
	message: "Couldn't save SSO groups.",
	comment: 'Status when saving the SSO groups of a role fails.',
});

interface RoleSsoGroupsPanelProps {
	readonly guildId: string;
	readonly roleId: string;
	readonly editable: boolean;
}

export function RoleSsoGroupsPanel({guildId, roleId, editable}: RoleSsoGroupsPanelProps) {
	const {i18n} = useLingui();
	const catalog = useSsoGroupCatalog(guildId);
	const [saved, setSaved] = useState<Array<string> | null>(null);
	const [draft, setDraft] = useState<Array<string>>([]);
	const [loadFailed, setLoadFailed] = useState(false);
	const [saving, setSaving] = useState(false);
	const [status, setStatus] = useState('');

	useEffect(() => {
		let cancelled = false;
		setSaved(null);
		setStatus('');
		void http
			.get<GuildRoleSsoGroupsResponse>(Endpoints.GUILD_ROLE_SSO_GROUPS(guildId, roleId))
			.then((response) => {
				if (cancelled) return;
				setSaved(response.body.groups);
				setDraft(response.body.groups);
			})
			.catch(() => {
				if (!cancelled) setLoadFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [guildId, roleId]);

	if (loadFailed || catalog.failed) {
		return <p className={styles.description}>{i18n._(LOAD_FAILED)}</p>;
	}
	if (saved == null || catalog.groups == null) {
		return <p className={styles.description}>{i18n._(LOADING)}</p>;
	}
	const dirty = !sameGroups(draft, saved);

	const handleSave = async () => {
		setSaving(true);
		setStatus('');
		try {
			const response = await http.put<GuildRoleSsoGroupsResponse>(Endpoints.GUILD_ROLE_SSO_GROUPS(guildId, roleId), {
				body: {groups: draft},
			});
			setSaved(response.body.groups);
			setDraft(response.body.groups);
			setStatus(i18n._(SAVED));
		} catch {
			setStatus(i18n._(SAVE_FAILED));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className={styles.panel} data-flx="guild.sso.role-sso-groups-panel">
			<p className={styles.description}>{i18n._(DESCRIPTION)}</p>
			{!editable && <p className={styles.description}>{i18n._(READ_ONLY)}</p>}
			<SsoGroupPicker
				catalog={catalog.groups}
				selected={draft}
				onChange={(groups) => {
					setDraft(groups);
					setStatus('');
				}}
				disabled={!editable || saving}
			/>
			{editable && (
				<div className={styles.actions}>
					<Button
						small={true}
						onClick={() => void handleSave()}
						disabled={!dirty}
						submitting={saving}
						data-flx="guild.sso.role-sso-groups-panel.save"
					>
						{i18n._(SAVE)}
					</Button>
					<Button
						small={true}
						variant="secondary"
						onClick={() => setDraft(saved)}
						disabled={!dirty || saving}
						data-flx="guild.sso.role-sso-groups-panel.reset"
					>
						{i18n._(RESET)}
					</Button>
					{status && <span className={styles.description}>{status}</span>}
				</div>
			)}
		</div>
	);
}
