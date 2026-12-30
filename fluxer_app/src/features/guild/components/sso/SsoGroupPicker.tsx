// SPDX-License-Identifier: AGPL-3.0-or-later

import {Endpoints} from '@app/features/app/constants/Endpoints';
import styles from '@app/features/guild/components/sso/SsoGroupPicker.module.css';
import {http} from '@app/features/platform/transport/RestTransport';
import {remFromPx} from '@app/features/theme/layout/RemFromPx';
import {Checkbox} from '@app/features/ui/checkbox/Checkbox';
import {Input} from '@app/features/ui/components/form/FormInput';
import type {GuildSsoGroup, GuildSsoGroupsResponse} from '@fluxer/schema/src/domains/guild/GuildSsoSchemas';
import {msg} from '@lingui/core/macro';
import {useLingui} from '@lingui/react/macro';
import {MagnifyingGlassIcon, PlusIcon, XIcon} from '@phosphor-icons/react';
import {useEffect, useMemo, useState} from 'react';

const SELECTED_SUMMARY = msg({
	message: '{selected} of {total, plural, one {# group} other {# groups}} selected',
	comment: 'Summary above the SSO group picker. {total} counts every group the picker offers.',
});
const SEARCH_PLACEHOLDER = msg({
	message: 'Search or type a group name',
	comment:
		'Placeholder of the search input in the SSO group picker. Typing a name that is not listed offers to add it.',
});
const ADD_GROUP = msg({
	message: 'Add group "{name}"',
	comment: 'Button in the SSO group picker that adds a group name the identity provider has not pushed through SCIM.',
});
const REMOVE_GROUP = msg({
	message: 'Remove {name}',
	comment: 'Accessible label of the remove button on a selected SSO group chip.',
});
const GROUP_MEMBER_COUNT = msg({
	message: '{count, plural, one {# member} other {# members}}',
	comment: 'Number of members the identity provider pushed for an SSO group, shown next to the group name.',
});
const GROUP_NOT_FROM_SCIM = msg({
	message: 'Not synced by SCIM',
	comment:
		'Shown next to an SSO group name that was typed by hand; its members are only known when they sign in with SSO.',
});
const NO_GROUPS = msg({
	message: 'Your identity provider has not pushed any groups through SCIM yet. Type a group name to add it.',
	comment: 'Empty state of the SSO group picker.',
});
const NO_MATCHES = msg({
	message: 'No groups match.',
	comment: 'Shown in the SSO group picker when the search matches no group.',
});

export function sameGroups(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
	return a.length === b.length && a.every((group) => b.includes(group));
}

export function useSsoGroupCatalog(guildId: string): {groups: Array<GuildSsoGroup> | null; failed: boolean} {
	const [groups, setGroups] = useState<Array<GuildSsoGroup> | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		let cancelled = false;
		void http
			.get<GuildSsoGroupsResponse>(Endpoints.GUILD_SSO_GROUPS(guildId))
			.then((response) => {
				if (!cancelled) setGroups(response.body.groups);
			})
			.catch(() => {
				if (!cancelled) setFailed(true);
			});
		return () => {
			cancelled = true;
		};
	}, [guildId]);
	return {groups, failed};
}

interface SsoGroupPickerProps {
	readonly catalog: ReadonlyArray<GuildSsoGroup>;
	readonly selected: ReadonlyArray<string>;
	readonly onChange: (groups: Array<string>) => void;
	readonly disabled: boolean;
}

export function SsoGroupPicker({catalog, selected, onChange, disabled}: SsoGroupPickerProps) {
	const {i18n} = useLingui();
	const [query, setQuery] = useState('');
	const options = useMemo(() => {
		const known = new Map(catalog.map((group) => [group.name, group]));
		for (const name of selected) {
			if (!known.has(name)) known.set(name, {name, member_count: null, source: 'configured'});
		}
		return [...known.values()].sort((a, b) => a.name.localeCompare(b.name));
	}, [catalog, selected]);
	const selectedSet = new Set(selected);
	const trimmed = query.trim();
	const needle = trimmed.toLowerCase();
	const visible = needle ? options.filter((group) => group.name.toLowerCase().includes(needle)) : options;
	const canAdd = trimmed.length > 0 && trimmed.length <= 256 && !options.some((group) => group.name === trimmed);
	const toggle = (name: string, checked: boolean) =>
		onChange(checked ? [...selected, name] : selected.filter((value) => value !== name));
	const addTyped = () => {
		if (!canAdd) return;
		onChange([...selected, trimmed]);
		setQuery('');
	};

	return (
		<div className={styles.picker} data-flx="guild.sso.group-picker">
			<div className={styles.summary} data-flx="guild.sso.group-picker.summary">
				{i18n._(SELECTED_SUMMARY, {selected: selected.length, total: options.length})}
			</div>
			{selected.length > 0 && (
				<div className={styles.chips} data-flx="guild.sso.group-picker.chips">
					{selected.map((name) => (
						<span key={name} className={styles.chip} data-flx="guild.sso.group-picker.chip">
							{name}
							{!disabled && (
								<button
									type="button"
									className={styles.chipRemove}
									aria-label={i18n._(REMOVE_GROUP, {name})}
									onClick={() => toggle(name, false)}
									data-flx="guild.sso.group-picker.chip.remove"
								>
									<XIcon size={remFromPx(12)} weight="bold" />
								</button>
							)}
						</span>
					))}
				</div>
			)}
			{!disabled && (
				<Input
					type="text"
					value={query}
					placeholder={i18n._(SEARCH_PLACEHOLDER)}
					onChange={(event) => setQuery(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === 'Enter') {
							event.preventDefault();
							addTyped();
						}
					}}
					leftIcon={<MagnifyingGlassIcon size={remFromPx(16)} weight="bold" />}
					maxLength={256}
					data-flx="guild.sso.group-picker.search"
				/>
			)}
			<div className={styles.list} role="group" data-flx="guild.sso.group-picker.list">
				{canAdd && !disabled && (
					<button type="button" className={styles.addRow} onClick={addTyped} data-flx="guild.sso.group-picker.add">
						<PlusIcon size={remFromPx(14)} weight="bold" />
						{i18n._(ADD_GROUP, {name: trimmed})}
					</button>
				)}
				{visible.map((group) => (
					<div key={group.name} className={styles.row} data-flx="guild.sso.group-picker.row">
						<Checkbox
							checked={selectedSet.has(group.name)}
							disabled={disabled}
							size="small"
							onChange={(checked) => toggle(group.name, checked)}
						>
							<span className={styles.groupName}>{group.name}</span>
						</Checkbox>
						<span className={styles.meta}>
							{group.member_count == null
								? i18n._(GROUP_NOT_FROM_SCIM)
								: i18n._(GROUP_MEMBER_COUNT, {count: group.member_count})}
						</span>
					</div>
				))}
				{visible.length === 0 && !canAdd && (
					<p className={styles.empty}>{i18n._(options.length === 0 ? NO_GROUPS : NO_MATCHES)}</p>
				)}
			</div>
		</div>
	);
}
