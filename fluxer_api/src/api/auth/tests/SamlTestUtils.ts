// SPDX-License-Identifier: AGPL-3.0-or-later

import {readFileSync} from 'node:fs';
import {SignedXml} from 'xml-crypto';

const KEY = readFileSync(new URL('./fixtures/saml_test_key.pem', import.meta.url), 'utf8');
const CERT = readFileSync(new URL('./fixtures/saml_test_cert.pem', import.meta.url), 'utf8');

export const TEST_SAML_CERTIFICATE = CERT;
export const TEST_SAML_IDP_ENTITY_ID = 'https://idp.example.com';
export const TEST_SAML_IDP_SSO_URL = 'https://example.com/saml/sso';

const SAML_NS = 'urn:oasis:names:tc:SAML:2.0:assertion';
const SAMLP_NS = 'urn:oasis:names:tc:SAML:2.0:protocol';
const DS_NS = 'http://www.w3.org/2000/09/xmldsig#';

export function buildSignedSamlResponse(params: {
	requestId: string;
	acsUrl: string;
	spEntityId: string;
	idpEntityId?: string;
	nameId: string;
	attributes: Record<string, Array<string>>;
	signResponse?: boolean;
}): string {
	const now = new Date();
	const issueInstant = now.toISOString();
	const notBefore = new Date(now.getTime() - 60_000).toISOString();
	const notOnOrAfter = new Date(now.getTime() + 300_000).toISOString();
	const attributeXml = Object.entries(params.attributes)
		.map(
			([name, values]) =>
				`<saml:Attribute Name="${name}">${values
					.map((value) => `<saml:AttributeValue>${escapeXml(value)}</saml:AttributeValue>`)
					.join('')}</saml:Attribute>`,
		)
		.join('');
	const assertion =
		`<saml:Assertion xmlns:saml="${SAML_NS}" ID="_assertion1" Version="2.0" IssueInstant="${issueInstant}">` +
		`<saml:Issuer>${escapeXml(params.idpEntityId ?? TEST_SAML_IDP_ENTITY_ID)}</saml:Issuer>` +
		'<saml:Subject>' +
		`<saml:NameID>${escapeXml(params.nameId)}</saml:NameID>` +
		'<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">' +
		`<saml:SubjectConfirmationData NotOnOrAfter="${notOnOrAfter}" Recipient="${escapeXml(params.acsUrl)}" InResponseTo="${escapeXml(params.requestId)}"/>` +
		'</saml:SubjectConfirmation>' +
		'</saml:Subject>' +
		`<saml:Conditions NotBefore="${notBefore}" NotOnOrAfter="${notOnOrAfter}">` +
		`<saml:AudienceRestriction><saml:Audience>${escapeXml(params.spEntityId)}</saml:Audience></saml:AudienceRestriction>` +
		'</saml:Conditions>' +
		`<saml:AttributeStatement>${attributeXml}</saml:AttributeStatement>` +
		'</saml:Assertion>';
	const signer = new SignedXml({
		privateKey: KEY,
		publicCert: CERT,
		signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
		canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
		getKeyInfoContent: () =>
			`<ds:X509Data><ds:X509Certificate>${CERT.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')}</ds:X509Certificate></ds:X509Data>`,
	});
	signer.addReference({
		xpath: "//*[local-name(.)='Assertion']",
		transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
		digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
	});
	signer.computeSignature(assertion, {
		prefix: 'ds',
		location: {reference: "//*[local-name(.)='Assertion']", action: 'prepend'},
		existingPrefixes: {saml: SAML_NS, ds: DS_NS},
	});
	const signedAssertion = signer.getSignedXml();
	const response =
		`<samlp:Response xmlns:samlp="${SAMLP_NS}" xmlns:saml="${SAML_NS}" ID="_response1" Version="2.0" IssueInstant="${issueInstant}" ` +
		`Destination="${escapeXml(params.acsUrl)}" InResponseTo="${escapeXml(params.requestId)}">` +
		`<saml:Issuer>${escapeXml(params.idpEntityId ?? TEST_SAML_IDP_ENTITY_ID)}</saml:Issuer>` +
		'<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>' +
		signedAssertion +
		'</samlp:Response>';
	if (!params.signResponse) {
		return Buffer.from(response, 'utf8').toString('base64');
	}
	const responseSigner = new SignedXml({
		privateKey: KEY,
		publicCert: CERT,
		signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
		canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
		getKeyInfoContent: () =>
			`<ds:X509Data><ds:X509Certificate>${CERT.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')}</ds:X509Certificate></ds:X509Data>`,
	});
	responseSigner.addReference({
		xpath: "//*[local-name(.)='Response']",
		transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
		digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
	});
	responseSigner.computeSignature(response, {
		prefix: 'ds',
		location: {reference: "//*[local-name(.)='Response']", action: 'prepend'},
		existingPrefixes: {samlp: SAMLP_NS, saml: SAML_NS, ds: DS_NS},
	});
	return Buffer.from(responseSigner.getSignedXml(), 'utf8').toString('base64');
}

function escapeXml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;');
}
