import { afterEach, describe, expect, it, vi } from 'vitest'
import { getIgdbMcpAccessToken } from '../src/services/igdb-mcp'

const credentials = {
	IGDB_MCP_CLIENT_ID: 'mcp-test-client',
	IGDB_MCP_CLIENT_SECRET: 'mcp-test-secret',
}

function tokenResponse(accessToken: string, expiresIn = 3600): Response {
	return Response.json({
		access_token: accessToken,
		expires_in: expiresIn,
		token_type: 'Bearer',
	})
}

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

describe('IGDB MCP OAuth', () => {
	it('requests a token with Basic Auth and reuses it until near expiry', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(tokenResponse('mcp-token-one', 0.1))
			.mockResolvedValueOnce(tokenResponse('mcp-token-two'))
		vi.stubGlobal('fetch', fetchMock)

		await expect(getIgdbMcpAccessToken(credentials)).resolves.toBe(
			'mcp-token-one'
		)
		await expect(getIgdbMcpAccessToken(credentials)).resolves.toBe(
			'mcp-token-one'
		)

		expect(fetchMock).toHaveBeenCalledOnce()
		const [url, init] = fetchMock.mock.calls[0]
		expect(String(url)).toBe('https://mcp-auth.igdb.com/oauth2/token')
		expect(init?.method).toBe('POST')
		expect(new Headers(init?.headers).get('authorization')).toBe(
			`Basic ${btoa(`${credentials.IGDB_MCP_CLIENT_ID}:${credentials.IGDB_MCP_CLIENT_SECRET}`)}`
		)
		expect(new Headers(init?.headers).get('content-type')).toBe(
			'application/x-www-form-urlencoded'
		)
		expect(new URLSearchParams(String(init?.body)).get('grant_type')).toBe(
			'client_credentials'
		)

		await new Promise((resolve) => setTimeout(resolve, 120))
		await expect(getIgdbMcpAccessToken(credentials)).resolves.toBe(
			'mcp-token-two'
		)
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it('coalesces concurrent token requests for the same credentials', async () => {
		let resolveResponse!: (response: Response) => void
		const fetchMock = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveResponse = resolve
				})
		)
		vi.stubGlobal('fetch', fetchMock)

		const first = getIgdbMcpAccessToken({
			...credentials,
			IGDB_MCP_CLIENT_ID: 'concurrent-client',
		})
		const second = getIgdbMcpAccessToken({
			...credentials,
			IGDB_MCP_CLIENT_ID: 'concurrent-client',
		})
		expect(fetchMock).toHaveBeenCalledOnce()

		resolveResponse(tokenResponse('concurrent-token'))
		await expect(Promise.all([first, second])).resolves.toEqual([
			'concurrent-token',
			'concurrent-token',
		])
	})

	it('does not cache malformed token responses', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(
				Response.json({
					access_token: 'bad-token',
					expires_in: 3600,
					token_type: 'MAC',
				})
			)
			.mockResolvedValueOnce(tokenResponse('valid-token'))
		vi.stubGlobal('fetch', fetchMock)
		const env = {
			...credentials,
			IGDB_MCP_CLIENT_ID: 'malformed-response-client',
		}

		await expect(getIgdbMcpAccessToken(env)).rejects.toThrow(
			'IGDB MCP OAuth response did not contain a valid bearer token and expiry'
		)
		await expect(getIgdbMcpAccessToken(env)).resolves.toBe('valid-token')
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})

	it('surfaces OAuth HTTP errors without exposing credentials', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response('unauthorized', { status: 401 }))
		vi.stubGlobal('fetch', fetchMock)
		const env = { ...credentials, IGDB_MCP_CLIENT_ID: 'http-error-client' }

		await expect(getIgdbMcpAccessToken(env)).rejects.toThrow(
			'IGDB MCP OAuth token request failed with status 401'
		)
	})
})
