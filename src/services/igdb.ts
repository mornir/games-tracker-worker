import {
	createIGDB,
	defineSelection,
	type IGDBClient,
	type ResultOf,
} from 'igdb-kit'
import type { Env } from '../types'

export const SEARCH_GAME_FIELDS = defineSelection(
	'games',
	'name',
	'slug',
	'cover.url',
	'first_release_date',
	'rating'
)

export const DETAIL_GAME_FIELDS = defineSelection(
	'games',
	'name',
	'slug',
	'summary',
	'storyline',
	'cover.url',
	'artworks.url',
	'screenshots.url',
	'first_release_date',
	'rating',
	'rating_count',
	'genres.name',
	'platforms.name',
	'game_modes.name',
	'themes.name',
	'involved_companies.company.name',
	'involved_companies.developer',
	'involved_companies.publisher'
)

export const GAME_TIME_TO_BEAT_FIELDS = defineSelection(
	'game_time_to_beats',
	'game_id',
	'hastily',
	'normally',
	'completely',
	'count'
)

export type SearchGame = ResultOf<typeof SEARCH_GAME_FIELDS>
export type GameDetails = ResultOf<typeof DETAIL_GAME_FIELDS>

let cachedClient:
	| {
			clientId: string
			clientSecret: string
			client: IGDBClient
	  }
	| undefined

export function getIGDBClient(env: Env): IGDBClient {
	if (
		cachedClient?.clientId === env.TWITCH_CLIENT_ID &&
		cachedClient.clientSecret === env.TWITCH_CLIENT_SECRET
	) {
		return cachedClient.client
	}

	const client = createIGDB({
		clientId: env.TWITCH_CLIENT_ID,
		clientSecret: env.TWITCH_CLIENT_SECRET,
		fetch: (input, init) => globalThis.fetch(input, init),
	})
	cachedClient = {
		clientId: env.TWITCH_CLIENT_ID,
		clientSecret: env.TWITCH_CLIENT_SECRET,
		client,
	}
	return client
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isGame(value: unknown): value is { id: number } {
	return (
		isRecord(value) &&
		typeof value.id === 'number' &&
		Number.isSafeInteger(value.id)
	)
}

function isOptionalIntegerField(
	value: Record<string, unknown>,
	field: 'hastily' | 'normally' | 'completely' | 'count'
): boolean {
	if (!(field in value)) return true
	const fieldValue = value[field]
	return (
		fieldValue === null ||
		(typeof fieldValue === 'number' && Number.isSafeInteger(fieldValue))
	)
}

export function assertValidGame(value: unknown): void {
	if (!isGame(value)) {
		throw new Error('IGDB games response did not contain valid results')
	}
}

export function assertValidGameTimeToBeat(value: unknown): void {
	if (
		!isRecord(value) ||
		typeof value.game_id !== 'number' ||
		!Number.isSafeInteger(value.game_id) ||
		!isOptionalIntegerField(value, 'hastily') ||
		!isOptionalIntegerField(value, 'normally') ||
		!isOptionalIntegerField(value, 'completely') ||
		!isOptionalIntegerField(value, 'count')
	) {
		throw new Error(
			'IGDB game_time_to_beats response did not contain valid results'
		)
	}
}
