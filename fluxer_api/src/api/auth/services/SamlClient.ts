// SPDX-License-Identifier: AGPL-3.0-or-later

import {randomBytes} from 'node:crypto';
import {type CacheItem, type CacheProvider, type Profile, SAML, ValidateInResponseTo} from '@node-saml/node-saml';
import type {ICacheService} from '@pkgs/cache/src/ICacheService';
import {DOMParser} from '@xmldom/xmldom';
import {seconds} from 'itty-time';

const SAML_REQUEST_TTL_SECONDS = seconds('10 minutes');
const SAML_CLOCK_SKEW_MS = 60_000;

const DEFAULT_EMAIL_ATTRIBUTES = [
	'email',
	'mail',
	'urn:oid:0.9.2342.19200300.100.1.3',
	'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
];
const DEFAULT_USERNAME_ATTRIBUTES = [
	'username',
	'preferred_username',
	'urn:oid:0.9.2342.19200300.100.1.3',
	'http://schemas.xmlsoap.org/claims/CommonName',
	'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn',
];
const DEFAULT_NAME_ATTRIBUTES = ['name', 'displayName', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name'];
const DEFAULT_GROUP_ATTRIBUTES = [
	'roles',
	'groups',
	'http://schemas.microsoft.com/ws/2008/06/identity/claims/role',
	'http://schemas.xmlsoap.org/claims/Group',
];

export interface SamlProviderConfig {
	idpEntityId: string;
	idpSsoUrl: string;
	idpCertificate: string;
	spEntityId: string;
	acsUrl: string;
	emailAttribute: string | null;
	nameAttribute: string | null;
	usernameAttribute: string | null;
	groupsAttribute: string | null;
	groupsClaim: string | null;
}

export interface SamlVerifiedIdentity {
	nameId: string;
	email: string | null;
	emailVerified: boolean;
	preferredUsername: string | null;
	name: string | null;
	groups: Array<string> | null;
}

class SamlRequestCacheProvider implements CacheProvider {
	constructor(private readonly cache: ICacheService) {}

	private key(id: string): string {
		return `sso:saml-request:${id}`;
	}

	async saveAsync(key: string, value: string): Promise<CacheItem | null> {
		await this.cache.set(this.key(key), value, SAML_REQUEST_TTL_SECONDS);
		return {value, createdAt: Date.now()};
	}

	async getAsync(key: string): Promise<string | null> {
		return this.cache.get<string>(this.key(key));
	}

	async removeAsync(key: string | null): Promise<string | null> {
		if (!key) return null;
		return this.cache.getAndDelete<string>(this.key(key));
	}

	async consumeAsync(key: string): Promise<string | null> {
		return this.cache.getAndDelete<string>(this.key(key));
	}
}

function createSamlClient(config: SamlProviderConfig, cache: ICacheService, requestIdRef: {value?: string}): SAML {
	return new SAML({
		callbackUrl: config.acsUrl,
		entryPoint: config.idpSsoUrl,
		issuer: config.spEntityId,
		idpCert: config.idpCertificate,
		idpIssuer: config.idpEntityId,
		audience: config.spEntityId,
		wantAssertionsSigned: true,
		wantAuthnResponseSigned: false,
		acceptedClockSkewMs: SAML_CLOCK_SKEW_MS,
		validateInResponseTo: ValidateInResponseTo.always,
		requestIdExpirationPeriodMs: SAML_REQUEST_TTL_SECONDS * 1000,
		rejectReplayedAssertions: false,
		disableRequestedAuthnContext: true,
		identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified',
		cacheProvider: new SamlRequestCacheProvider(cache),
		generateUniqueId: () => {
			requestIdRef.value = `_${randomBytes(20).toString('hex')}`;
			return requestIdRef.value;
		},
	});
}

function readAttribute(profile: Profile, name: string | null): Array<string> | null {
	const attributes = profile['attributes'];
	if (typeof attributes !== 'object' || attributes === null) return null;
	const record = attributes as Record<string, unknown>;
	const candidates = name ? [name] : [];
	for (const candidate of candidates) {
		const raw = record[candidate];
		if (typeof raw === 'string') return [raw];
		if (Array.isArray(raw)) {
			const values = raw.filter((value): value is string => typeof value === 'string' && value.length > 0);
			if (values.length > 0) return values;
		}
	}
	return null;
}

function firstAttribute(profile: Profile, preferred: string | null, fallbacks: Array<string>): string | null {
	for (const name of preferred ? [preferred] : []) {
		const values = readAttribute(profile, name);
		const value = values?.[0]?.trim();
		if (value) return value;
	}
	for (const name of fallbacks) {
		const values = readAttribute(profile, name);
		const value = values?.[0]?.trim();
		if (value) return value;
	}
	return null;
}

function readGroups(profile: Profile, config: SamlProviderConfig): Array<string> | null {
	const names = [config.groupsAttribute, config.groupsClaim, ...DEFAULT_GROUP_ATTRIBUTES].filter(
		(name): name is string => Boolean(name?.trim()),
	);
	for (const name of names) {
		const values = readAttribute(profile, name);
		if (values !== null) return values.map((value) => value.trim()).filter(Boolean);
	}
	return null;
}

export async function buildSamlAuthorizationUrl(
	config: SamlProviderConfig,
	cache: ICacheService,
	state: string,
): Promise<{authorizationUrl: string; requestId: string}> {
	const requestIdRef: {value?: string} = {};
	const saml = createSamlClient(config, cache, requestIdRef);
	const authorizationUrl = await saml.getAuthorizeUrlAsync(state, {});
	if (!requestIdRef.value) {
		throw new Error('SAML AuthnRequest did not generate a request ID');
	}
	return {authorizationUrl, requestId: requestIdRef.value};
}

function readResponseInResponseTo(samlResponseXml: string): string | null {
	const doc = new DOMParser().parseFromString(samlResponseXml, 'text/xml');
	const response = doc.documentElement;
	if (response?.localName !== 'Response') return null;
	return response.getAttribute('InResponseTo') || null;
}

export async function verifySamlResponse(
	config: SamlProviderConfig,
	cache: ICacheService,
	samlResponseBase64: string,
	expectedRequestId: string | undefined,
): Promise<SamlVerifiedIdentity> {
	const requestIdRef: {value?: string} = {};
	const saml = createSamlClient(config, cache, requestIdRef);
	let responseXml: string;
	try {
		responseXml = Buffer.from(samlResponseBase64, 'base64').toString('utf8');
	} catch {
		throw new Error('SAMLResponse is not valid base64');
	}
	const inResponseTo = readResponseInResponseTo(responseXml);
	if (expectedRequestId && inResponseTo !== expectedRequestId) {
		throw new Error('SAMLResponse InResponseTo does not match the sign-in request');
	}
	const result = await saml.validatePostResponseAsync({SAMLResponse: samlResponseBase64});
	const profile = result.profile;
	if (!profile) {
		throw new Error('SAMLResponse did not contain a profile');
	}
	const nameId = profile.nameID?.trim();
	if (!nameId) {
		throw new Error('SAMLResponse did not contain a NameID');
	}
	const email =
		firstAttribute(profile, config.emailAttribute, DEFAULT_EMAIL_ATTRIBUTES) ?? (nameId.includes('@') ? nameId : null);
	const preferredUsername =
		firstAttribute(profile, config.usernameAttribute, DEFAULT_USERNAME_ATTRIBUTES) ??
		(email ? email.split('@')[0] : null);
	const name = firstAttribute(profile, config.nameAttribute, DEFAULT_NAME_ATTRIBUTES) ?? preferredUsername;
	const groups = readGroups(profile, config);
	return {
		nameId,
		email,
		emailVerified: email !== null,
		preferredUsername,
		name,
		groups,
	};
}

export function buildSamlServiceProviderMetadata(config: {spEntityId: string; acsUrl: string}): string {
	const escapeXml = (value: string) =>
		value
			.replaceAll('&', '&amp;')
			.replaceAll('<', '&lt;')
			.replaceAll('>', '&gt;')
			.replaceAll('"', '&quot;')
			.replaceAll("'", '&apos;');
	return (
		'<?xml version="1.0" encoding="UTF-8"?>' +
		'<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" ' +
		`entityID="${escapeXml(config.spEntityId)}">` +
		'<md:SPSSODescriptor AuthnRequestsSigned="false" WantAssertionsSigned="true" ' +
		'protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">' +
		'<md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified</md:NameIDFormat>' +
		'<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" ' +
		`Location="${escapeXml(config.acsUrl)}" index="0" isDefault="true"/>` +
		'</md:SPSSODescriptor>' +
		'</md:EntityDescriptor>'
	);
}
