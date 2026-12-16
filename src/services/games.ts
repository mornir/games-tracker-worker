import type { Env, TimeToBeat } from '../types'
import {
	assertValidGame,
	assertValidGameTimeToBeat,
	DETAIL_GAME_FIELDS,
	GAME_TIME_TO_BEAT_FIELDS,
	getIGDBClient,
	SEARCH_GAME_FIELDS,
	type GameDetails,
	type SearchGame,
} from './igdb'

function normalizeSearchSlug(value: string): string {
	return value
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-|-$/g, '')
}

export async function searchGames(
	query: string,
	env: Env
): Promise<SearchGame[]> {
	const igdb = getIGDBClient(env)
	const slug = normalizeSearchSlug(query)
	const [exact, slugPrefix, relevance] = await Promise.allSettled([
		igdb.games
			.select(...SEARCH_GAME_FIELDS)
			.where((game) =>
				game.name
					.eq(query)
					.and(
						game.version_parent.isNull(),
						game.game_type.type.ne('Pack / Addon')
					)
			),
		slug
			? igdb.games
					.select(...SEARCH_GAME_FIELDS)
					.where((game) =>
						game.slug
							.startsWith(slug)
							.and(
								game.version_parent.isNull(),
								game.game_type.type.ne('Pack / Addon')
							)
					)
			: Promise.resolve([] as SearchGame[]),
		igdb.games
			.select(...SEARCH_GAME_FIELDS)
			.search(query)
			.where((game) =>
				game.version_parent
					.isNull()
					.and(game.game_type.type.ne('Pack / Addon'))
			),
	])

	if (exact.status === 'rejected') {
		console.error('IGDB exact-title game search failed', exact.reason)
	}
	if (slugPrefix.status === 'rejected') {
		console.error('IGDB slug-prefix game search failed', slugPrefix.reason)
	}
	if (relevance.status === 'rejected') {
		console.error('IGDB relevance game search failed', relevance.reason)
	}
	if (
		exact.status === 'rejected' &&
		slugPrefix.status === 'rejected' &&
		relevance.status === 'rejected'
	) {
		throw new Error('Unable to complete the IGDB game search')
	}

	const games = new Map<number, SearchGame>()
	if (exact.status === 'fulfilled') {
		for (const game of exact.value) {
			assertValidGame(game)
			games.set(game.id, game)
		}
	}
	if (slugPrefix.status === 'fulfilled') {
		for (const game of slugPrefix.value) {
			assertValidGame(game)
			if (!games.has(game.id)) games.set(game.id, game)
		}
	}
	if (relevance.status === 'fulfilled') {
		for (const game of relevance.value) {
			assertValidGame(game)
			if (!games.has(game.id)) games.set(game.id, game)
		}
	}

	return [...games.values()].sort(
		(a, b) => Number(a.rating == null) - Number(b.rating == null)
	)
}

export async function getGame(
	id: number,
	env: Env
): Promise<(GameDetails & { time_to_beat: TimeToBeat | null }) | undefined> {
	const igdb = getIGDBClient(env)
	const [gameResult, timeToBeatResult] = await Promise.allSettled([
		igdb.games.select(...DETAIL_GAME_FIELDS).findById(id),
		igdb.game_time_to_beats
			.select(...GAME_TIME_TO_BEAT_FIELDS)
			.where((time) => time.game_id.eq(id))
			.first(),
	])
	if (gameResult.status === 'rejected') throw gameResult.reason

	const game = gameResult.value
	if (game) assertValidGame(game)
	if (!game) return undefined

	let timeToBeat: TimeToBeat | null = null
	try {
		if (timeToBeatResult.status === 'rejected') {
			throw timeToBeatResult.reason
		}
		const record = timeToBeatResult.value
		if (record) {
			assertValidGameTimeToBeat(record)
			timeToBeat = {
				hastily: record.hastily ?? null,
				normally: record.normally ?? null,
				completely: record.completely ?? null,
				count: record.count ?? null,
			}
		}
	} catch (error) {
		console.error(`IGDB game time to beat request failed for game ${id}`, error)
	}

	return { ...game, time_to_beat: timeToBeat }
}
