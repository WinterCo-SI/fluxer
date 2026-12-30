// SPDX-License-Identifier: AGPL-3.0-or-later

import {inflateRawSync} from 'node:zlib';
import {
	createAuthHarness,
	createTestAccount,
	enableSso,
	setUserACLs,
	type TestAccount,
} from '@app/api/auth/tests/AuthTestUtils';
import {
	buildSignedSamlResponse,
	TEST_SAML_CERTIFICATE,
	TEST_SAML_IDP_ENTITY_ID,
	TEST_SAML_IDP_SSO_URL,
} from '@app/api/auth/tests/SamlTestUtils';
import {Config} from '@app/api/Config';
import {deriveSamlServiceProviderUrls} from '@app/api/instance/SsoConfigValidation';
import type {ApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilderWithoutAuth} from '@app/api/test/TestRequestBuilder';
import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';

interface SsoStartResponse {
	authorization_url: string;
	state: string;
	redirect_uri: string;
	client_binding: string;
}

interface SsoCompleteResponse {
	token: string;
	user_id: string;
	redirect_to: string;
}

function parseSamlRequestUrl(authorizationUrl: string): {requestId: string; relayState: string} {
	const query = new URL(authorizationUrl).searchParams;
	const samlRequest = query.get('SAMLRequest');
	const relayState = query.get('RelayState');
	if (!samlRequest || !relayState) throw new Error('Missing SAML parameters');
	const xml = inflateRawSync(Buffer.from(samlRequest, 'base64')).toString('utf8');
	const match = xml.match(/\bID="([^"]+)"/);
	if (!match) throw new Error('Missing AuthnRequest ID');
	return {requestId: match[1], relayState};
}

describe('Auth SAML SSO flow', () => {
	let harness: ApiTestHarness;
	let admin: TestAccount;

	beforeAll(async () => {
		harness = await createAuthHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		admin = await createTestAccount(harness);
		admin = await setUserACLs(harness, admin, ['admin:authenticate', 'instance:config:update', 'instance:config:view']);
		await enableSso(harness, admin.token, {
			protocol: 'saml',
			issuer: TEST_SAML_IDP_ENTITY_ID,
			saml_idp_sso_url: TEST_SAML_IDP_SSO_URL,
			saml_idp_certificate: TEST_SAML_CERTIFICATE,
			allowed_domains: ['example.com'],
		});
	});

	afterAll(async () => {
		await harness?.shutdown();
	});

	it('signs in with a signed SAML assertion and shows the metadata', async () => {
		const metadata = await harness.app.request('/auth/sso/saml/metadata');
		expect(metadata.status).toBe(200);
		expect(await metadata.text()).toContain('EntityDescriptor');

		const start = await createBuilderWithoutAuth<SsoStartResponse>(harness)
			.post('/auth/sso/start')
			.body({redirect_to: '/me'})
			.execute();
		const redirectUrl = new URL(start.authorization_url);
		expect(redirectUrl.searchParams.get('state')).toBe(start.state);
		const redirectResponse = await harness.app.request(
			`/auth/sso/saml/redirect?state=${encodeURIComponent(start.state)}`,
		);
		expect(redirectResponse.status).toBe(302);
		const {requestId, relayState} = parseSamlRequestUrl(redirectResponse.headers.get('location') ?? '');
		expect(relayState).toBe(start.state);

		const sp = deriveSamlServiceProviderUrls(Config.endpoints.apiPublic, null);
		const samlResponse = buildSignedSamlResponse({
			requestId,
			acsUrl: sp.acsUrl,
			spEntityId: sp.spEntityId,
			nameId: 'saml-user-1',
			signResponse: true,
			attributes: {
				email: ['saml-user@example.com'],
				username: ['samluser'],
				name: ['SAML User'],
				roles: ['staff'],
			},
		});
		const acsResponse = await harness.app.request('/auth/sso/saml/acs', {
			method: 'POST',
			headers: {'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '127.0.0.1'},
			body: new URLSearchParams({SAMLResponse: samlResponse, RelayState: start.state}).toString(),
		});
		expect(acsResponse.status).toBe(303);
		const location = new URL(acsResponse.headers.get('location') ?? '');
		const code = location.searchParams.get('code');
		expect(code, location.searchParams.get('error_description') ?? '').toBeTruthy();
		expect(location.searchParams.get('state')).toBe(start.state);

		const completed = await createBuilderWithoutAuth<SsoCompleteResponse>(harness)
			.post('/auth/sso/complete')
			.body({code, state: start.state, client_binding: start.client_binding})
			.execute();
		expect(completed.token).toBeTruthy();
		expect(completed.redirect_to).toBe('/me');
	});

	it('signs in the account SCIM provisioned for the same subject', async () => {
		const scimToken = 'scim-test-token-0123456789abcdef0123456789abcdef';
		await enableSso(harness, admin.token, {
			protocol: 'saml',
			issuer: TEST_SAML_IDP_ENTITY_ID,
			saml_idp_sso_url: TEST_SAML_IDP_SSO_URL,
			saml_idp_certificate: TEST_SAML_CERTIFICATE,
			allowed_domains: ['example.com'],
			scim_enabled: true,
			scim_token: scimToken,
		});
		const scimResponse = await harness.requestJson({
			path: '/scim/v2/Users',
			method: 'POST',
			headers: {authorization: `Bearer ${scimToken}`},
			body: {
				userName: 'scim-saml@example.com',
				externalId: 'seat-group-777',
				displayName: 'SCIM SAML User',
				emails: [{value: 'scim-saml@example.com', primary: true}],
				active: true,
			},
		});
		expect(scimResponse.status).toBe(201);
		const scimUser = (await scimResponse.json()) as {id: string};

		const start = await createBuilderWithoutAuth<SsoStartResponse>(harness).post('/auth/sso/start').body({}).execute();
		const redirectResponse = await harness.app.request(
			`/auth/sso/saml/redirect?state=${encodeURIComponent(start.state)}`,
		);
		const {requestId} = parseSamlRequestUrl(redirectResponse.headers.get('location') ?? '');
		const sp = deriveSamlServiceProviderUrls(Config.endpoints.apiPublic, null);
		const samlResponse = buildSignedSamlResponse({
			requestId,
			acsUrl: sp.acsUrl,
			spEntityId: sp.spEntityId,
			nameId: '777',
			attributes: {
				email: ['scim-saml@example.com'],
				username: ['scimsaml'],
				name: ['SCIM SAML User'],
			},
		});
		const acsResponse = await harness.app.request('/auth/sso/saml/acs', {
			method: 'POST',
			headers: {'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '127.0.0.1'},
			body: new URLSearchParams({SAMLResponse: samlResponse, RelayState: start.state}).toString(),
		});
		const location = new URL(acsResponse.headers.get('location') ?? '');
		const code = location.searchParams.get('code');
		expect(code, location.searchParams.get('error_description') ?? '').toBeTruthy();
		const completed = await createBuilderWithoutAuth<SsoCompleteResponse>(harness)
			.post('/auth/sso/complete')
			.body({code, state: start.state, client_binding: start.client_binding})
			.execute();
		expect(completed.user_id).toBe(scimUser.id);
	});

	it('rejects a tampered SAML response', async () => {
		const start = await createBuilderWithoutAuth<SsoStartResponse>(harness).post('/auth/sso/start').body({}).execute();
		const redirectResponse = await harness.app.request(
			`/auth/sso/saml/redirect?state=${encodeURIComponent(start.state)}`,
		);
		const {requestId} = parseSamlRequestUrl(redirectResponse.headers.get('location') ?? '');
		const sp = deriveSamlServiceProviderUrls(Config.endpoints.apiPublic, null);
		const samlResponse = buildSignedSamlResponse({
			requestId,
			acsUrl: sp.acsUrl,
			spEntityId: sp.spEntityId,
			nameId: 'saml-user-2',
			attributes: {email: ['saml-user-2@example.com']},
		});
		const tampered = Buffer.from(samlResponse, 'base64')
			.toString('utf8')
			.replace('saml-user-2@example.com', 'attacker@example.com');
		const acsResponse = await harness.app.request('/auth/sso/saml/acs', {
			method: 'POST',
			headers: {'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '127.0.0.1'},
			body: new URLSearchParams({
				SAMLResponse: Buffer.from(tampered, 'utf8').toString('base64'),
				RelayState: start.state,
			}).toString(),
		});
		expect(acsResponse.status).toBe(303);
		const location = new URL(acsResponse.headers.get('location') ?? '');
		expect(location.searchParams.get('error')).toBe('server_error');
		expect(location.searchParams.get('code')).toBeNull();
	});
});
