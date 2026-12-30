// SPDX-License-Identifier: AGPL-3.0-or-later

import {authorizeBot, createTestBotAccount} from '@app/api/bot/tests/BotTestUtils';
import {setupTestGuildWithMembers} from '@app/api/channel/tests/ChannelTestUtils';
import type {IGatewayService} from '@app/api/infrastructure/IGatewayService';
import {getGatewayService} from '@app/api/middleware/ServiceRegistry';
import {type ApiTestHarness, createApiTestHarness} from '@app/api/test/ApiTestHarness';
import {createBuilder} from '@app/api/test/TestRequestBuilder';
import {WebhookService} from '@app/api/webhook/WebhookService';
import {APIErrorCodes} from '@fluxer/constants/src/ApiErrorCodes';
import {Permissions} from '@fluxer/constants/src/ChannelConstants';
import {ValidationErrorCodes} from '@fluxer/constants/src/ValidationErrorCodes';
import type {MessageResponse} from '@fluxer/schema/src/domains/message/MessageResponseSchemas';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type MockInstance, vi} from 'vitest';

describe('Bot message username override', () => {
	let harness: ApiTestHarness;
	let dispatchGuild: MockInstance<IGatewayService['dispatchGuild']>;

	beforeAll(async () => {
		harness = await createApiTestHarness();
	});

	beforeEach(async () => {
		await harness.reset();
		dispatchGuild = vi.spyOn(getGatewayService(), 'dispatchGuild');
	});

	afterEach(() => {
		dispatchGuild.mockRestore();
	});

	afterAll(async () => {
		await harness.shutdown();
	});

	async function setup() {
		const {owner, members, systemChannel} = await setupTestGuildWithMembers(harness, 1);
		const member = members[0]!;
		const bot = await createTestBotAccount(harness);
		await authorizeBot(
			harness,
			owner.token,
			bot.appId,
			['bot'],
			systemChannel.guild_id,
			Permissions.ADMINISTRATOR.toString(),
		);
		return {owner, member, botToken: `Bot ${bot.botToken}`, channelId: systemChannel.id};
	}

	async function sendAs(token: string, channelId: string, body: Record<string, unknown>, status = 200) {
		return createBuilder<MessageResponse>(harness, token)
			.post(`/channels/${channelId}/messages`)
			.body({content: 'hello', ...body})
			.expect(status)
			.execute();
	}

	function dispatchedMessageCreate(messageId: string): MessageResponse | undefined {
		const call = dispatchGuild.mock.calls.find(
			([params]) => params.event === 'MESSAGE_CREATE' && (params.data as {id?: string} | undefined)?.id === messageId,
		);
		return call?.[0].data as MessageResponse | undefined;
	}

	it('shows the override in the REST response, gateway broadcast, and message reads for bots', async () => {
		const {botToken, channelId} = await setup();

		const sent = await sendAs(botToken, channelId, {username: '  Override Name  '});

		expect(sent.author.username).toBe('Override Name');
		expect(sent.author.global_name).toBeNull();
		expect(sent.author.bot).toBe(true);

		expect(dispatchedMessageCreate(sent.id)?.author.username).toBe('Override Name');

		const fetched = await createBuilder<MessageResponse>(harness, botToken)
			.get(`/channels/${channelId}/messages/${sent.id}`)
			.execute();
		expect(fetched.author.username).toBe('Override Name');

		const listed = await createBuilder<Array<MessageResponse>>(harness, botToken)
			.get(`/channels/${channelId}/messages`)
			.execute();
		expect(listed.find((message) => message.id === sent.id)?.author.username).toBe('Override Name');
	});

	it('leaves bot messages without a username unchanged', async () => {
		const {botToken, channelId} = await setup();

		const sent = await sendAs(botToken, channelId, {});

		expect(sent.author.username).not.toBe('Override Name');
		expect(sent.author.bot).toBe(true);
	});

	it('rejects a username override from a non-bot account', async () => {
		const {member, channelId} = await setup();

		const error = await createBuilder<{
			code: string;
			errors?: Array<{path: string; code?: string}>;
		}>(harness, member.token)
			.post(`/channels/${channelId}/messages`)
			.body({content: 'hello', username: 'Not A Bot'})
			.expect(400, APIErrorCodes.INVALID_FORM_BODY)
			.execute();

		expect(error.errors?.[0]?.code).toBe(ValidationErrorCodes.MESSAGE_USERNAME_REQUIRES_BOT);
	});

	it('rejects a username longer than the webhook name limit', async () => {
		const {botToken, channelId} = await setup();

		const error = await createBuilder<{
			code: string;
			errors?: Array<{path: string; code?: string}>;
		}>(harness, botToken)
			.post(`/channels/${channelId}/messages`)
			.body({content: 'hello', username: 'x'.repeat(81)})
			.expect(400, APIErrorCodes.INVALID_FORM_BODY)
			.execute();

		expect(error.errors?.[0]?.code).toBe(ValidationErrorCodes.WEBHOOK_NAME_LENGTH_INVALID);
	});

	it('shows a per-message avatar stored under the bot user', async () => {
		const {botToken, channelId} = await setup();
		const resolveAvatar = vi
			.spyOn(WebhookService.prototype, 'resolveExternalAvatar')
			.mockResolvedValue('bridgedavatar');
		try {
			const sent = await sendAs(botToken, channelId, {
				username: 'Bridged User',
				avatar_url: 'https://cdn.example.org/avatars/1/a.png',
			});

			expect(resolveAvatar).toHaveBeenCalledWith({
				entityId: BigInt(sent.author.id),
				avatarUrl: 'https://cdn.example.org/avatars/1/a.png',
			});
			expect(sent.author.avatar).toBe('bridgedavatar');
			expect(sent.author.username).toBe('Bridged User');
			expect(dispatchedMessageCreate(sent.id)?.author.avatar).toBe('bridgedavatar');
			const fetched = await createBuilder<MessageResponse>(harness, botToken)
				.get(`/channels/${channelId}/messages/${sent.id}`)
				.execute();
			expect(fetched.author.avatar).toBe('bridgedavatar');

			const plain = await sendAs(botToken, channelId, {});
			expect(plain.author.avatar).not.toBe('bridgedavatar');
		} finally {
			resolveAvatar.mockRestore();
		}
	});

	it('sends without a custom avatar when the image cannot be fetched', async () => {
		const {botToken, channelId} = await setup();
		const plain = await sendAs(botToken, channelId, {});
		const sent = await sendAs(botToken, channelId, {avatar_url: 'https://cdn.example.org/missing.png'});
		expect(sent.author.avatar).toBe(plain.author.avatar);
	});

	it('rejects an avatar override from a non-bot account', async () => {
		const {member, channelId} = await setup();

		const error = await createBuilder<{
			code: string;
			errors?: Array<{path: string; code?: string}>;
		}>(harness, member.token)
			.post(`/channels/${channelId}/messages`)
			.body({content: 'hello', avatar_url: 'https://cdn.example.org/a.png'})
			.expect(400, APIErrorCodes.INVALID_FORM_BODY)
			.execute();

		expect(error.errors?.[0]?.code).toBe(ValidationErrorCodes.MESSAGE_AVATAR_URL_REQUIRES_BOT);
	});

	it('does not change the override when the message is edited', async () => {
		const {botToken, channelId} = await setup();
		const sent = await sendAs(botToken, channelId, {username: 'First Name'});

		const edited = await createBuilder<MessageResponse>(harness, botToken)
			.patch(`/channels/${channelId}/messages/${sent.id}`)
			.body({content: 'edited', username: 'Second Name'})
			.execute();

		expect(edited.author.username).toBe('First Name');
	});
});
