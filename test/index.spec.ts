import { createExecutionContext, SELF } from 'cloudflare:test'
import { afterEach, describe, it, expect, vi } from 'vitest'
import worker from '../src/index'

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>
const testEnv = {
	OPENAI_API_KEY: 'test-openai-key',
	TWITCH_CLIENT_ID: 'test-client',
	TWITCH_CLIENT_SECRET: 'test-secret',
	IGDB_MCP_CLIENT_ID: 'test-mcp-client',
	IGDB_MCP_CLIENT_SECRET: 'test-mcp-secret',
}

function stubCache(cachedResponse?: Response) {
	const cache = {
		match: vi.fn(async () => cachedResponse?.clone()),
		put: vi.fn(async () => undefined),
	}
	vi.stubGlobal('caches', { default: cache })
	return cache
}

function igdbResponse(
	url: string,
	init: RequestInit | undefined,
	respond: (query: string) => unknown | Response
): Response {
	const body = String(init?.body)
	if (url.endsWith('/multiquery')) {
		const blocks = [
			...body.matchAll(/query\s+\w+\s+"([^"]+)"\s+\{([\s\S]*?)\};/g),
		].map(([, name, query]) => ({ name, query }))
		const results = blocks.map(({ query }) => respond(query))
		if (results.some((result) => result instanceof Response)) {
			return new Response(null, { status: 400 })
		}
		return Response.json(
			blocks.map(({ name }, index) => ({
				name,
				result: results[index],
			}))
		)
	}

	const result = respond(body)
	return result instanceof Response ? result : Response.json(result)
}

afterEach(() => {
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
})

describe('game search endpoint', () => {
	it('puts exact title matches first, then merges slug and relevance results by ID', async () => {
		const cache = stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({ access_token: 'test-token', expires_in: 3600 })
				}

				return igdbResponse(url, init, (query) =>
					query.includes('where name =')
						? [
								{ id: 2, name: 'Exact title match' },
								{ id: 4, name: 'Another exact title match' },
							]
						: query.includes('where slug')
							? [{ id: 5, name: 'Slug match' }]
							: query.includes('search "')
								? [
										{ id: 1, name: 'Relevant' },
										{ id: 2, name: 'Also relevant' },
									]
								: []
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/search?q=zelda%22%5C'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'merge-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			games: [
				{ id: 2, name: 'Exact title match' },
				{ id: 4, name: 'Another exact title match' },
				{ id: 5, name: 'Slug match' },
				{ id: 1, name: 'Relevant' },
			],
		})
		const queries = fetchMock.mock.calls
			.filter(([url]) => String(url).includes('api.igdb.com'))
			.map(([, init]) => String(init?.body))
		expect(queries).toHaveLength(2)
		const exactAndSlugQuery = queries.find((body) =>
			body.includes('query games')
		)
		const relevanceQuery = queries.find((body) => body.includes('search "'))
		if (exactAndSlugQuery === undefined) {
			throw new Error('Expected exact and slug queries to be combined')
		}
		expect(relevanceQuery).toBeDefined()
		const escapedQuery = 'zelda\\"\\\\'
		expect(exactAndSlugQuery).toContain(
			`where name = "${escapedQuery}" & version_parent = null & game_type != (3,13) & (game_status = null | game_status != (5,6,7,8)) & themes != (42);`
		)
		expect(exactAndSlugQuery.match(/version_parent = null/g)).toHaveLength(2)
		expect(exactAndSlugQuery.match(/game_type != \(3,13\)/g)).toHaveLength(2)
		expect(exactAndSlugQuery).toContain(
			'where slug ~ "zelda"* & version_parent = null & game_type != (3,13) & (game_status = null | game_status != (5,6,7,8)) & themes != (42);'
		)
		expect(relevanceQuery).toContain(`search "${escapedQuery}";`)
		expect(relevanceQuery).toContain(
			'version_parent = null & (game_type = null | game_type != (3,13)) & (game_status = null | game_status != (5,6,7,8)) & themes != (42);'
		)
		expect(relevanceQuery).toContain(
			'fields name,slug,cover.url,first_release_date,rating;'
		)
		expect(response.headers.get('Cache-Control')).toBe(
			'public, max-age=60, s-maxage=300'
		)
		expect(cache.put).toHaveBeenCalledOnce()
	})

	it('finds Pokémon Añil using normalized slug prefixes for accented and unaccented queries', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({ access_token: 'anil-token', expires_in: 3600 })
				}

				return igdbResponse(url, init, (query) =>
					query.includes('where slug ~')
						? [{ id: 123, name: 'Pokémon Añil', slug: 'pokemon-anil' }]
						: []
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		for (const [clientId, query] of [
			['anil-unaccented-test', 'pokemon anil'],
			['anil-accented-test', 'Pokémon Añil'],
		]) {
			const response = await worker.fetch(
				new IncomingRequest(
					`https://example.com/games/search?q=${encodeURIComponent(query)}`
				),
				{ ...testEnv, TWITCH_CLIENT_ID: clientId },
				createExecutionContext()
			)

			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({
				games: [{ id: 123, name: 'Pokémon Añil', slug: 'pokemon-anil' }],
			})
		}

		const queries = fetchMock.mock.calls
			.map(([, init]) => String(init?.body))
			.filter((body) => body.includes('where slug ~'))
		expect(queries).toHaveLength(2)
		for (const query of queries) {
			expect(query).toContain('where slug ~ "pokemon-anil"*')
			expect(query).toContain(
				'fields name,slug,cover.url,first_release_date,rating;'
			)
		}
	})

	it('returns Dispatch as the first result for an exact title search', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({
						access_token: 'dispatch-token',
						expires_in: 3600,
					})
				}

				return igdbResponse(url, init, (query) =>
					query.includes('where name =')
						? [{ id: 325609, name: 'Dispatch' }]
						: [{ id: 1, name: 'Other result' }]
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/search?q=dispatch'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'dispatch-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		const body = await response.json<{
			games: Array<{ id: number; name: string }>
		}>()
		expect(body.games[0]).toEqual({ id: 325609, name: 'Dispatch' })
	})

	it('puts games without a rating after rated games while preserving result order', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({
						access_token: 'rating-token',
						expires_in: 3600,
					})
				}

				return igdbResponse(url, init, (query) =>
					query.includes('where name =')
						? [
								{ id: 1, name: 'Unrated exact match' },
								{ id: 2, name: 'Rated exact match', rating: 80 },
							]
						: query.includes('where slug ~')
							? []
							: query.includes('search "')
								? [
										{ id: 3, name: 'Rated relevant match', rating: 75 },
										{ id: 4, name: 'Null-rated relevant match', rating: null },
									]
								: []
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/search?q=test'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'rating-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		const body = await response.json<{ games: Array<{ id: number }> }>()
		expect(body.games.map((game) => game.id)).toEqual([2, 3, 1, 4])
	})

	it('returns the successful result sets if one IGDB request fails', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({ access_token: 'test-token', expires_in: 3600 })
				}
				return igdbResponse(url, init, (query) =>
					query.includes('where slug ~')
						? [{ id: 10, name: 'Slug result' }]
						: query.includes('where name =')
							? new Response(null, { status: 403 })
							: query.includes('search "')
								? [{ id: 9, name: 'Available result' }]
								: []
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/search?q=test'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'partial-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			games: [
				{ id: 10, name: 'Slug result' },
				{ id: 9, name: 'Available result' },
			],
		})
	})

	it('returns an error when all IGDB search requests fail', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input).includes('oauth2/token')) {
					return Response.json({
						access_token: 'test-token',
						expires_in: 3600,
					})
				}
				return igdbResponse(
					String(input),
					init,
					() => new Response(null, { status: 403 })
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/search?q=test'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'failed-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(502)
		expect(await response.json()).toEqual({
			error: 'Unable to complete the IGDB game search',
		})
	})

	it('rejects invalid search parameters without calling IGDB', async () => {
		const fetchMock = vi.fn()
		vi.stubGlobal('fetch', fetchMock)

		for (const url of [
			'https://example.com/games/search',
			'https://example.com/games/search?q=',
			'https://example.com/games/search?q=one&q=two',
			'https://example.com/games/search?q=test&query=fields',
			`https://example.com/games/search?q=${'a'.repeat(101)}`,
			'https://example.com/games/search?q=bad%0Aquery',
		]) {
			const response = await worker.fetch(
				new IncomingRequest(url),
				{ ...testEnv, TWITCH_CLIENT_ID: `invalid-${url.length}` },
				createExecutionContext()
			)
			expect(response.status).toBe(400)
			expect(await response.json()).toHaveProperty('error')
		}
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('rejects non-GET search requests', async () => {
		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/search?q=test', {
				method: 'POST',
			}),
			testEnv,
			createExecutionContext()
		)
		expect(response.status).toBe(405)
		expect(response.headers.get('Allow')).toBe('GET')
	})
})

describe('game detail endpoint', () => {
	it('fetches a game by ID using a fixed field selection', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({
						access_token: 'detail-token',
						expires_in: 3600,
					})
				}
				return igdbResponse(url, init, (query) => {
					if (query.includes('where id = 42;')) {
						expect(query).toContain('fields name,slug,summary')
						expect(query).toContain('involved_companies.company.name')
						expect(query).toContain('artworks.image_type.id')
						return [{ id: 42, name: 'Test game', summary: 'Details' }]
					}

					expect(query).toContain('where game_id = 42;')
					expect(query).toContain(
						'fields game_id,hastily,normally,completely,count;'
					)
					return [
						{
							game_id: 42,
							hastily: 3600,
							normally: 7200,
							completely: 14400,
							count: 25,
						},
					]
				})
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/42'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'detail-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			game: {
				id: 42,
				name: 'Test game',
				summary: 'Details',
				backdrop: null,
				time_to_beat: {
					hastily: 3600,
					normally: 7200,
					completely: 14400,
					count: 25,
				},
			},
		})
		const igdbRequests = fetchMock.mock.calls.filter(([url]) =>
			String(url).includes('api.igdb.com')
		)
		expect(igdbRequests).toHaveLength(1)
		expect(String(igdbRequests[0][0]).endsWith('/multiquery')).toBe(true)
	})

	it.each([
		{
			description: 'prefers key art over an earlier recognized artwork',
			artworks: [
				{ url: 'missing-type' },
				{ url: 'unknown-type', image_type: { id: 999 } },
				{ url: 'white-logo', image_type: { id: 5 } },
				{ url: 'key-art-with-logo', image_type: { id: 3 } },
				{ url: 'artwork-first', image_type: { id: 1 } },
				{ url: 'key-art', image_type: { id: 2 } },
				{ url: 'key-art-later', image_type: { id: 2 } },
			],
			screenshots: [{ url: 'screenshot' }],
			expectedBackdrop: 'key-art',
		},
		{
			description: 'falls back to the first non-logo artwork without key art',
			artworks: [
				{ url: 'alternative-cover', image_type: { id: 10 } },
				{ url: 'artwork-later', image_type: { id: 1 } },
			],
			screenshots: [{ url: 'screenshot' }],
			expectedBackdrop: 'alternative-cover',
		},
		{
			description: 'falls back to the first screenshot if no artwork qualifies',
			artworks: [
				{ url: 'black-logo', image_type: { id: 6 } },
				{ url: 'historical-logo', image_type: { id: 14 } },
				{ url: 'unknown-type', image_type: { id: 999 } },
			],
			screenshots: [{ url: 'screenshot-first' }, { url: 'screenshot-later' }],
			expectedBackdrop: 'screenshot-first',
		},
		{
			description: 'returns null if no artwork or screenshot is available',
			artworks: [],
			screenshots: [],
			expectedBackdrop: null,
		},
	])('selects a backdrop: $description', async ({
		artworks,
		screenshots,
		expectedBackdrop,
	}) => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({
						access_token: 'backdrop-token',
						expires_in: 3600,
					})
				}
				return igdbResponse(url, init, (query) =>
					query.includes('where id = 42;')
						? [{ id: 42, name: 'Backdrop game', artworks, screenshots }]
						: []
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/42'),
			{
				...testEnv,
				TWITCH_CLIENT_ID: `backdrop-${expectedBackdrop ?? 'none'}`,
			},
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		const body = await response.json<{ game: { backdrop: string | null } }>()
		expect(body.game.backdrop).toBe(expectedBackdrop)
	})

	it('returns null Time to Beat data when IGDB has no record', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({
						access_token: 'empty-time-token',
						expires_in: 3600,
					})
				}
				return igdbResponse(url, init, (query) =>
					query.includes('where id = 43;')
						? [{ id: 43, name: 'No estimate' }]
						: []
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/43'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'empty-time-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			game: {
				id: 43,
				name: 'No estimate',
				time_to_beat: null,
				backdrop: null,
			},
		})
	})

	it('returns game details with null Time to Beat data when its IGDB request fails', async () => {
		stubCache()
		const errorSpy = vi
			.spyOn(console, 'error')
			.mockImplementation(() => undefined)
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input)
				if (url.includes('oauth2/token')) {
					return Response.json({
						access_token: 'failed-time-token',
						expires_in: 3600,
					})
				}
				return igdbResponse(url, init, (query) =>
					query.includes('where id = 46;')
						? [{ id: 46, name: 'Available details' }]
						: new Response(null, { status: 403 })
				)
			}
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/46'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'failed-time-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			game: {
				id: 46,
				name: 'Available details',
				time_to_beat: null,
				backdrop: null,
			},
		})
		expect(errorSpy).toHaveBeenCalledWith(
			'IGDB game time to beat request failed for game 46',
			expect.any(Error)
		)
	})

	it('returns a gateway error when the game detail query fails', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) =>
				String(input).includes('oauth2/token')
					? Response.json({
							access_token: 'failed-game-token',
							expires_in: 3600,
						})
					: igdbResponse(String(input), init, (query) =>
							query.includes('where id = 47;')
								? new Response(null, { status: 403 })
								: []
						)
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/47'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'failed-game-test' },
			createExecutionContext()
		)

		expect(response.status).toBe(502)
		expect(await response.json()).toEqual({
			error: 'Unable to retrieve game details',
		})
	})

	it('returns 404 when IGDB has no matching game', async () => {
		stubCache()
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) =>
				String(input).includes('oauth2/token')
					? Response.json({
							access_token: 'missing-token',
							expires_in: 3600,
						})
					: igdbResponse(String(input), init, () => [])
		)
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/44'),
			{ ...testEnv, TWITCH_CLIENT_ID: 'missing-test' },
			createExecutionContext()
		)
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ error: 'Game not found' })
	})

	it('serves cached successful game responses without calling IGDB', async () => {
		const cache = stubCache(
			Response.json({ game: { id: 45, name: 'Cached game' } })
		)
		const fetchMock = vi.fn()
		vi.stubGlobal('fetch', fetchMock)

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/45'),
			testEnv,
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			game: { id: 45, name: 'Cached game' },
		})
		expect(cache.match).toHaveBeenCalledOnce()
		expect(cache.put).not.toHaveBeenCalled()
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('rejects invalid IDs and removes the generic IGDB proxy', async () => {
		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/0'),
			testEnv,
			createExecutionContext()
		)
		expect(response.status).toBe(400)

		const queryResponse = await worker.fetch(
			new IncomingRequest('https://example.com/games/42?fields=name'),
			testEnv,
			createExecutionContext()
		)
		expect(queryResponse.status).toBe(400)

		const proxyResponse = await worker.fetch(
			new IncomingRequest('https://example.com/v4/games', {
				method: 'POST',
				body: 'fields id;',
			}),
			testEnv,
			createExecutionContext()
		)
		expect(proxyResponse.status).toBe(404)
	})

	it('returns a consistent JSON error for unsupported methods', async () => {
		const response = await worker.fetch(
			new IncomingRequest('https://example.com/games/42', { method: 'POST' }),
			testEnv,
			createExecutionContext()
		)
		expect(response.status).toBe(405)
		expect(response.headers.get('Allow')).toBe('GET')
		expect(await response.json()).toEqual({ error: 'Method not allowed' })
	})
})

describe('discover endpoint', () => {
	const recommendations = [
		{ name: 'Recommendation One', gameId: 101, reason: 'Reason one.' },
		{ name: 'Recommendation Two', gameId: 102, reason: 'Reason two.' },
		{ name: 'Recommendation Three', gameId: null, reason: 'Reason three.' },
		{ name: 'Recommendation Four', gameId: 104, reason: 'Reason four.' },
		{ name: 'Recommendation Five', gameId: 105, reason: 'Reason five.' },
	]
	const candidates = recommendations.map((recommendation) => ({
		...recommendation,
		similar_to_disliked_games: false,
	}))
	const library = {
		games: [
			{
				title: 'Highly Rated RPG',
				genres: ['Role-playing (RPG)'],
				status: 'BEAT',
				userRating: 'loved',
				summary: 'A story-rich role-playing game.',
			},
			{
				title: 'Disliked Survival Game',
				genres: ['Survival', 'Crafting'],
				status: 'QUIT',
				userRating: 'disliked',
				summary:
					'A harsh survival game focused on crafting and resource scarcity.',
			},
			{
				title: 'Mixed Strategy Game',
				genres: ['Strategy'],
				userRating: 'mixed',
			},
			{ title: 'Unrated Puzzle Game', genres: ['Puzzle'] },
		],
	}

	function stubOpenAIResponse(output: unknown) {
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, _init?: RequestInit) => {
				if (String(input) === 'https://mcp-auth.igdb.com/oauth2/token') {
					return Response.json({
						access_token: 'test-mcp-access-token',
						expires_in: 3600,
						token_type: 'Bearer',
					})
				}

				return Response.json({
					output: [
						{
							id: 'msg_123',
							type: 'message',
							role: 'assistant',
							status: 'completed',
							content: [
								{
									type: 'output_text',
									annotations: [],
									text: JSON.stringify(output),
								},
							],
						},
					],
				})
			}
		)
		vi.stubGlobal('fetch', fetchMock)
		return fetchMock
	}

	it('returns OpenAI recommendations and requests ten games', async () => {
		const fetchMock = stubOpenAIResponse({ recommendations: candidates })
		const response = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ recommendations })
		expect(response.headers.get('Cache-Control')).toBe('no-store')
		expect(fetchMock).toHaveBeenCalledTimes(2)

		const [tokenUrl, tokenInit] = fetchMock.mock.calls[0]
		expect(String(tokenUrl)).toBe('https://mcp-auth.igdb.com/oauth2/token')
		expect(new Headers(tokenInit?.headers).get('authorization')).toBe(
			`Basic ${btoa('test-mcp-client:test-mcp-secret')}`
		)
		expect(new URLSearchParams(String(tokenInit?.body)).get('grant_type')).toBe(
			'client_credentials'
		)

		const [url, init] = fetchMock.mock.calls[1]
		expect(String(url)).toBe('https://api.openai.com/v1/responses')
		const requestBody = JSON.parse(String(init?.body))
		expect(requestBody).toMatchObject({
			model: 'gpt-6-luna',
			text: {
				format: {
					type: 'json_schema',
					name: 'game_recommendations',
					strict: true,
					schema: {
						properties: {
							recommendations: {
								items: {
									required: [
										'name',
										'gameId',
										'reason',
										'similar_to_disliked_games',
									],
								},
							},
						},
					},
				},
			},
			tools: [
				{
					type: 'mcp',
					server_label: 'igdb',
					server_url: 'https://mcp.igdb.com/mcp',
					allowed_tools: ['search'],
					require_approval: 'never',
					authorization: 'test-mcp-access-token',
					headers: {
						'client-id': 'test-mcp-client',
					},
				},
			],
			tool_choice: { type: 'mcp', server_label: 'igdb', name: 'search' },
		})
		const modelInput = JSON.parse(requestBody.input)
		expect(
			modelInput.library_preferences.strongly_liked_games[0]
		).toMatchObject({
			title: 'Highly Rated RPG',
		})
		expect(modelInput.library_preferences.disliked_games[0]).toMatchObject({
			title: 'Disliked Survival Game',
		})
		expect(modelInput.library_preferences.mixed_games[0].title).toBe(
			'Mixed Strategy Game'
		)
		expect(modelInput.library_preferences.unrated_games[0].title).toBe(
			'Unrated Puzzle Game'
		)
		for (const category of Object.values(
			modelInput.library_preferences
		) as Record<string, unknown>[][]) {
			for (const game of category) {
				expect(Object.keys(game).sort()).toEqual(
					Object.keys(game)
						.filter((key) =>
							['title', 'genres', 'developer', 'summary'].includes(key)
						)
						.sort()
				)
			}
		}
		expect(requestBody.instructions).toContain(
			'Suggest 10 distinct game recommendations'
		)
		expect(requestBody.instructions).toContain('hard negative constraints')
		expect(requestBody.instructions).toContain('similar_to_disliked_games')
		expect(requestBody.instructions).toContain('Never guess an IGDB ID')
		expect(new Headers(init?.headers).get('authorization')).toBe(
			'Bearer test-openai-key'
		)
	})

	it('rejects invalid JSON and malformed or empty libraries without calling OpenAI', async () => {
		const fetchMock = vi.fn()
		vi.stubGlobal('fetch', fetchMock)

		for (const body of [
			'{',
			JSON.stringify({ games: [] }),
			JSON.stringify({ games: [{ title: '' }] }),
		]) {
			const response = await worker.fetch(
				new IncomingRequest('https://example.com/discover', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body,
				}),
				{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
				createExecutionContext()
			)
			expect(response.status).toBe(400)
			expect(await response.json()).toHaveProperty('error')
		}

		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('requires a JSON request and the OpenAI API key', async () => {
		const fetchMock = vi.fn()
		vi.stubGlobal('fetch', fetchMock)

		const invalidContentType = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)
		expect(invalidContentType.status).toBe(415)

		const missingKey = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: '' },
			createExecutionContext()
		)
		expect(missingKey.status).toBe(500)
		expect(await missingKey.json()).toEqual({
			error: 'Discover service is not configured',
		})
		expect(fetchMock).not.toHaveBeenCalled()
	})

	it('passes through owned and repeated titles as returned by the model', async () => {
		const modelRecommendations = [
			{
				name: 'highly rated rpg',
				reason: 'The model selected a game already in the library.',
				gameId: 101,
				similar_to_disliked_games: false,
			},
			{ ...candidates[0], gameId: 101 },
			{ ...candidates[0], gameId: 101 },
			{ ...candidates[1], gameId: 102 },
			{ ...candidates[2], gameId: null },
		]
		stubOpenAIResponse({
			recommendations: modelRecommendations,
		})

		const result = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)

		expect(result.status).toBe(200)
		expect(await result.json()).toEqual({
			recommendations: modelRecommendations.map(({ name, gameId, reason }) => ({
				name,
				gameId,
				reason,
			})),
		})
	})

	it('filters candidates the model marks as similar to disliked games', async () => {
		stubOpenAIResponse({
			recommendations: [
				{
					name: 'Survival Crafting Clone',
					reason: 'It shares the core survival and crafting loop.',
					gameId: null,
					similar_to_disliked_games: true,
				},
				...candidates,
			],
		})

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ recommendations })
	})

	it('returns fewer than ten eligible recommendations without treating them as an error', async () => {
		stubOpenAIResponse({ recommendations: candidates.slice(0, 4) })

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			recommendations: recommendations.slice(0, 4),
		})
	})

	it('returns an empty recommendations array when the model has no eligible recommendations', async () => {
		stubOpenAIResponse({
			recommendations: [
				{
					name: 'Survival Crafting Clone',
					reason: 'It shares the core survival and crafting loop.',
					gameId: null,
					similar_to_disliked_games: true,
				},
			],
		})

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ recommendations: [] })
	})

	it('returns an empty recommendations array when the model recommends no games', async () => {
		stubOpenAIResponse({ recommendations: [] })

		const response = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ recommendations: [] })
	})

	it('returns a JSON error for unsupported methods and OpenAI failures', async () => {
		const errorSpy = vi
			.spyOn(console, 'error')
			.mockImplementation(() => undefined)
		const unsupportedMethod = await worker.fetch(
			new IncomingRequest('https://example.com/discover', { method: 'GET' }),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)
		expect(unsupportedMethod.status).toBe(405)
		expect(unsupportedMethod.headers.get('Allow')).toBe('POST')

		vi.stubGlobal(
			'fetch',
			vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
				Response.json({ error: { message: 'Bad request' } }, { status: 400 })
			)
		)
		const response = await worker.fetch(
			new IncomingRequest('https://example.com/discover', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(library),
			}),
			{ ...testEnv, OPENAI_API_KEY: 'test-openai-key' },
			createExecutionContext()
		)

		expect(response.status).toBe(502)
		expect(await response.json()).toEqual({
			error: 'Unable to generate game recommendations',
		})
		expect(errorSpy).toHaveBeenCalledWith(
			'Game discovery failed',
			expect.any(Error)
		)
	})
})

it('keeps the existing health endpoint response', async () => {
	const response = await SELF.fetch('https://example.com/health')
	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({ status: 'ok' })
})
