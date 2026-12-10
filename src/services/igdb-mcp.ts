import type { Env } from '../types'

const TOKEN_URL = 'https://mcp-auth.igdb.com/oauth2/token'

let cachedToken:
	| { clientId: string; clientSecret: string; value: string; expiresAt: number }
	| undefined
let tokenRequest:
	| { clientId: string; clientSecret: string; promise: Promise<string> }
	| undefined

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getBasicAuthorization(clientId: string, clientSecret: string): string {
	const bytes = new TextEncoder().encode(`${clientId}:${clientSecret}`)
	let binary = ''
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return `Basic ${btoa(binary)}`
}

export async function getIgdbMcpAccessToken(
	env: Pick<Env, 'IGDB_MCP_CLIENT_ID' | 'IGDB_MCP_CLIENT_SECRET'>
): Promise<string> {
	if (
		cachedToken?.clientId === env.IGDB_MCP_CLIENT_ID &&
		cachedToken.clientSecret === env.IGDB_MCP_CLIENT_SECRET &&
		Date.now() < cachedToken.expiresAt
	) {
		return cachedToken.value
	}

	if (
		tokenRequest?.clientId === env.IGDB_MCP_CLIENT_ID &&
		tokenRequest.clientSecret === env.IGDB_MCP_CLIENT_SECRET
	) {
		return tokenRequest.promise
	}

	const pending = (async () => {
		const response = await fetch(TOKEN_URL, {
			method: 'POST',
			headers: {
				Authorization: getBasicAuthorization(
					env.IGDB_MCP_CLIENT_ID,
					env.IGDB_MCP_CLIENT_SECRET
				),
				'Content-Type': 'application/x-www-form-urlencoded',
				Accept: 'application/json',
			},
			body: new URLSearchParams({ grant_type: 'client_credentials' }),
		})

		if (!response.ok) {
			throw new Error(
				`IGDB MCP OAuth token request failed with status ${response.status}`
			)
		}

		const data: unknown = await response.json()
		if (
			!isRecord(data) ||
			typeof data.access_token !== 'string' ||
			!data.access_token.trim() ||
			typeof data.expires_in !== 'number' ||
			!Number.isFinite(data.expires_in) ||
			data.expires_in <= 0 ||
			typeof data.token_type !== 'string' ||
			data.token_type.toLowerCase() !== 'bearer'
		) {
			throw new Error(
				'IGDB MCP OAuth response did not contain a valid bearer token and expiry'
			)
		}

		const lifetimeMs = data.expires_in * 1000
		cachedToken = {
			clientId: env.IGDB_MCP_CLIENT_ID,
			clientSecret: env.IGDB_MCP_CLIENT_SECRET,
			value: data.access_token,
			expiresAt: Date.now() + lifetimeMs - Math.min(60_000, lifetimeMs * 0.1),
		}
		return data.access_token
	})()

	tokenRequest = {
		clientId: env.IGDB_MCP_CLIENT_ID,
		clientSecret: env.IGDB_MCP_CLIENT_SECRET,
		promise: pending,
	}
	try {
		return await pending
	} finally {
		if (tokenRequest?.promise === pending) tokenRequest = undefined
	}
}
