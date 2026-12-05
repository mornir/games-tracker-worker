import type { Env, Game, TimeToBeat } from '../types';
import { POPULARITY_TYPES } from '../constants';
import { queryGameTimeToBeats, queryGames, queryPopularityPrimitives } from './igdb';

const SEARCH_FIELDS = 'id, name, slug, cover.url, first_release_date, rating';
const DISCOVER_FIELDS = SEARCH_FIELDS;
const DETAIL_FIELDS =
	'id, name, slug, summary, storyline, cover.url, artworks.url, screenshots.url, first_release_date, rating, rating_count, genres.name, platforms.name, game_modes.name, themes.name, involved_companies.company.name, involved_companies.developer, involved_companies.publisher';
const TIME_TO_BEAT_FIELDS = 'game_id, hastily, normally, completely, count';
const DISCOVER_LIMIT = 10;
const POPULAR_CANDIDATE_PAGE_SIZE = 500;
const POPULAR_RELEASE_WINDOW_MONTHS = 4;

export interface GameDiscoveries {
	popular: Game[];
	anticipated: Game[];
}

function escapeApicalypseString(value: string): string {
	return value
		.replace(/\\/g, '\\\\')
		.replace(/"/g, '\\"')
		.replace(/[\u0000-\u001f\u007f]/g, ' ');
}

function normalizeSearchSlug(value: string): string {
	return value
		.normalize('NFD')
		.replace(/\p{M}/gu, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-|-$/g, '');
}

function getPopularReleaseCutoff(): number {
	const now = new Date();
	const cutoff = new Date(
		Date.UTC(
			now.getUTCFullYear(),
			now.getUTCMonth() - POPULAR_RELEASE_WINDOW_MONTHS,
			1,
			now.getUTCHours(),
			now.getUTCMinutes(),
			now.getUTCSeconds(),
			now.getUTCMilliseconds(),
		),
	);
	const lastDayOfCutoffMonth = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate();
	cutoff.setUTCDate(Math.min(now.getUTCDate(), lastDayOfCutoffMonth));
	return Math.floor(cutoff.getTime() / 1000);
}

function isReleasedAfter(game: Game, timestamp: number): boolean {
	return typeof game.first_release_date === 'number' && game.first_release_date > timestamp;
}

function gameIdsClause(ids: number[]): string {
	return ids.length === 1 ? `${ids[0]}` : `(${ids.join(',')})`;
}

async function getRecentPopularGames(popularityTypeId: number, cutoff: number, env: Env): Promise<Game[]> {
	const popularGames: Game[] = [];
	let offset = 0;

	while (popularGames.length < DISCOVER_LIMIT) {
		const primitives = await queryPopularityPrimitives(
			'popularity_primitives',
			`fields game_id, popularity_type, value; where popularity_type = ${popularityTypeId}; sort value desc; limit ${POPULAR_CANDIDATE_PAGE_SIZE}; offset ${offset};`,
			env,
		);
		if (!primitives.length) break;

		const ids = [...new Set(primitives.map(({ game_id }) => game_id))];
		const games = await queryGames(
			'games',
			`where id = ${gameIdsClause(ids)} & first_release_date > ${cutoff}; fields ${DISCOVER_FIELDS}; limit ${POPULAR_CANDIDATE_PAGE_SIZE};`,
			env,
		);
		const gamesById = new Map(games.filter((game) => isReleasedAfter(game, cutoff)).map((game) => [game.id, game]));
		for (const primitive of primitives) {
			const game = gamesById.get(primitive.game_id);
			if (game) popularGames.push(game);
			if (popularGames.length === DISCOVER_LIMIT) break;
		}

		if (primitives.length < POPULAR_CANDIDATE_PAGE_SIZE) break;
		offset += primitives.length;
	}

	return popularGames;
}

export async function searchGames(query: string, env: Env): Promise<Game[]> {
	const escapedQuery = escapeApicalypseString(query);
	const slug = normalizeSearchSlug(query);
	const [exact, slugPrefix, relevance] = await Promise.allSettled([
		queryGames('games', `where name = "${escapedQuery}"; fields ${SEARCH_FIELDS};`, env),
		slug ? queryGames('games', `where slug ~ "${escapeApicalypseString(slug)}"*; fields ${SEARCH_FIELDS};`, env) : Promise.resolve([]),
		queryGames('games', `search "${escapedQuery}"; fields ${SEARCH_FIELDS};`, env),
	]);

	if (exact.status === 'rejected') {
		console.error('IGDB exact-title game search failed', exact.reason);
	}
	if (slugPrefix.status === 'rejected') {
		console.error('IGDB slug-prefix game search failed', slugPrefix.reason);
	}
	if (relevance.status === 'rejected') {
		console.error('IGDB relevance game search failed', relevance.reason);
	}
	if (exact.status === 'rejected' && slugPrefix.status === 'rejected' && relevance.status === 'rejected') {
		throw new Error('Unable to complete the IGDB game search');
	}

	const games = new Map<number, Game>();
	if (exact.status === 'fulfilled') {
		for (const game of exact.value) games.set(game.id, game);
	}
	if (slugPrefix.status === 'fulfilled') {
		for (const game of slugPrefix.value) {
			if (!games.has(game.id)) games.set(game.id, game);
		}
	}
	if (relevance.status === 'fulfilled') {
		for (const game of relevance.value) {
			if (!games.has(game.id)) games.set(game.id, game);
		}
	}

	return [...games.values()].sort((a, b) => Number(a.rating == null) - Number(b.rating == null));
}

export async function discoverGames(env: Env): Promise<GameDiscoveries> {
	const playingTypeId = POPULARITY_TYPES.find(({ name }) => name === 'Playing')?.id;
	const anticipatedTypeId = POPULARITY_TYPES.find(({ name }) => name === 'Most Wishlisted Upcoming')?.id;
	if (playingTypeId === undefined || anticipatedTypeId === undefined) {
		throw new Error('Required game discovery popularity types are not configured');
	}

	const [popular, anticipatedPrimitives] = await Promise.all([
		getRecentPopularGames(playingTypeId, getPopularReleaseCutoff(), env),
		queryPopularityPrimitives(
			'popularity_primitives',
			`fields game_id, popularity_type, value; where popularity_type = ${anticipatedTypeId}; sort value desc; limit ${DISCOVER_LIMIT};`,
			env,
		),
	]);

	const anticipatedIds = [...new Set(anticipatedPrimitives.map(({ game_id }) => game_id))];
	const anticipatedGames = anticipatedIds.length
		? await queryGames('games', `where id = ${gameIdsClause(anticipatedIds)}; fields ${DISCOVER_FIELDS}; limit ${DISCOVER_LIMIT};`, env)
		: [];
	const anticipatedGamesById = new Map(anticipatedGames.map((game) => [game.id, game]));
	const anticipated = anticipatedPrimitives.flatMap((primitive) => {
		const game = anticipatedGamesById.get(primitive.game_id);
		return game ? [game] : [];
	});

	return { popular, anticipated };
}

export async function getGame(id: number, env: Env): Promise<Game | undefined> {
	const [game] = await queryGames('games', `where id = ${id}; fields ${DETAIL_FIELDS}; limit 1;`, env);
	if (!game) return undefined;

	let timeToBeat: TimeToBeat | null = null;
	try {
		const [record] = await queryGameTimeToBeats(
			'game_time_to_beats',
			`where game_id = ${id}; fields ${TIME_TO_BEAT_FIELDS}; limit 1;`,
			env,
		);
		if (record) {
			timeToBeat = {
				hastily: record.hastily ?? null,
				normally: record.normally ?? null,
				completely: record.completely ?? null,
				count: record.count ?? null,
			};
		}
	} catch (error) {
		console.error(`IGDB game time to beat request failed for game ${id}`, error);
	}

	return { ...game, time_to_beat: timeToBeat };
}
