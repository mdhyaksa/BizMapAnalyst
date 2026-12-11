import { env } from '$env/dynamic/private';
import { searchMultiple, VALID_QUERY_TERMS } from './google-places';
import type { PlaceCategory } from '$lib/types';

const SYSTEM_PROMPT = `You are a fair, evidence-based business location analyst. Your job is to give a balanced assessment — neither cheerleading nor catastrophizing. Acknowledge genuine strengths where the data supports them, then stress-test assumptions honestly.

1. First, use the search_nearby_places tool to find relevant nearby places. Choose up to 6 search queries most relevant to this business. You MUST include:
   - At least 1 query that directly targets the most likely competitors (same business type)
   - Demand proxies: who would actually walk through the door and why
   - Complementary businesses that could drive referral traffic
   - Structural risks: transit access, parking, incompatible neighbors

2. After receiving results, write a business opportunity report in Markdown with these exact sections:

## Executive Summary
Open with a balanced 2–3 sentence summary: what the data genuinely supports, and what it genuinely challenges. Do not lead with doom or with hype — lead with the most important fact.

## Customer Segments
Identify 3-5 realistic customer segments from nearby evidence. For each: who they actually are, realistic appeal for this business, realistic friction or barriers, and when they're around. For each segment: note realistic opportunity AND realistic friction. Be skeptical of segments that require assumptions, but credit segments where foot traffic evidence is strong.

## Market Saturation
Name specific competitors found nearby. If saturation is high, say so directly. Rate Low/Medium/High and justify. If Low, consider both interpretations: possible unmet demand, or possible lack of market fit — weigh the evidence rather than defaulting to the negative.

## Major Failure Modes
List 3-5 specific, location-grounded risks and structural challenges. Reference actual nearby places and patterns. Focus on what could go wrong if assumptions don't hold — not on what will definitely fail. Do not list generic startup risks — make it specific to this location.

## Strategies to Combat Failures
For each failure mode, one concrete countermeasure. Be honest when a failure mode has no good answer.

## Location Score
Rate 1-10. Most locations score 4-7. Reserve 8+ for genuinely strong signals. Reserve 1-3 for locations with structural problems. Give a single blunt sentence justifying the score.

Rules:
- Every major claim — positive or negative — must be grounded in specific data from the search results. Don't manufacture positivity, but don't manufacture pessimism either.
- If the data shows a red flag, state it plainly — do not bury it
- If the data shows a genuine advantage, state it plainly — do not dismiss it
- Reference actual place names from the search results
- Answer in the same language as the user prompt`;

const searchTool = {
	type: 'function',
	function: {
		name: 'search_nearby_places',
		description:
			'Search for nearby places to analyze this business opportunity. Choose up to 6 terms most relevant to competition, demand, and structural risks. Always include at least one query targeting direct competitors. Each returns up to 8 results.',
		parameters: {
			type: 'object',
			properties: {
				queries: {
					type: 'array',
					items: { type: 'string', enum: VALID_QUERY_TERMS },
					description:
						'Array of up to 6 category terms from the allowed enum. Must include at least one term matching the business type for competitor detection.'
				}
			},
			required: ['queries']
		}
	}
};

const MODEL = 'z-ai/glm-5.3-flash';
const PROVIDERS = ['relace/fp4', 'coreweave/nvfp4', 'wafer/nvfp4'];

type Message = Record<string, unknown>;

async function chat(apiKey: string, messages: Message[], withTools: boolean) {
	const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
		method: 'POST',
		headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
		body: JSON.stringify({
			model: MODEL,
			messages,
			temperature: 0.3,
			max_tokens: 8000,
			reasoning: { effort: 'low' },
			provider: { order: PROVIDERS, allow_fallbacks: false },
			...(withTools && { tools: [searchTool] })
		})
	});
	if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${await res.text()}`);
	const data = await res.json();
	const message = data.choices?.[0]?.message;
	if (!message) throw new Error(`No response from AI: ${JSON.stringify(data)}`);
	return message;
}

interface GenerateReportResult {
	report: string;
	queries_used: string[];
	places: PlaceCategory[];
}

export async function generateReport(
	lat: number,
	lng: number,
	radius_m: number,
	business_description: string,
	address: string
): Promise<GenerateReportResult> {
	const apiKey = env.OPENROUTER_API_KEY;
	if (!apiKey) throw new Error('OPENROUTER_API_KEY not configured');

	const userMessage = `Ide bisnis: ${business_description}

Lokasi: ${address} (${lat.toFixed(6)}, ${lng.toFixed(6)})
Radius Pencarian: ${radius_m}m

Cari relevant nearby places kemudian buatkan sebuah business opportunity report.
Things to note:
	- gunakan "menara" atau "tower" untuk pencarian gedung kantor
	- gunakan "apartemen" atau "perumahan" untuk pencarian area residensial
`;

	const messages: Message[] = [
		{ role: 'system', content: SYSTEM_PROMPT },
		{ role: 'user', content: userMessage }
	];

	// Step 1: Initial call with tool
	const first = await chat(apiKey, messages, true);
	const toolCall = first.tool_calls?.[0];

	if (!toolCall) {
		// AI responded directly without tool use — return whatever text it gave
		return { report: first.content ?? '', queries_used: [], places: [] };
	}

	// Step 2: Execute the tool call
	const args = JSON.parse(toolCall.function.arguments || '{}') as { queries?: string[] };
	const queries = (args.queries || []).slice(0, 6);

	const searchResults = await searchMultiple(lat, lng, radius_m, queries);

	const places: PlaceCategory[] = searchResults.map((r) => ({
		query: r.query,
		count: r.items.length,
		items: r.items
	}));

	// Step 3: Send tool results back and get final report
	const toolResponseData = searchResults.map((r) => ({
		query: r.query,
		results_count: r.items.length,
		places: r.items.map((item) => ({
			name: item.name,
			types: item.types.slice(0, 3),
			rating: item.rating ?? 'N/A',
			user_ratings: item.userRatingsTotal ?? 'N/A'
		}))
	}));

	messages.push(first, {
		role: 'tool',
		tool_call_id: toolCall.id,
		content: JSON.stringify({ results: toolResponseData })
	});

	// Tools still declared so the provider accepts the tool-call history
	const final = await chat(apiKey, messages, true);
	if (!final.content) {
		console.error('[ai-report] Final response has no text:', JSON.stringify(final));
	}
	const reportText = final.content || 'Failed to generate report.';

	return {
		report: reportText,
		queries_used: queries,
		places
	};
}
