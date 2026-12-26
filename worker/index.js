// SubQ proxy on Cloudflare: one OpenAI-compatible URL in front of many keys.
// Hot path is one hop: key health lives in isolate memory and is only written to KV when a key dies.
const UPSTREAM = 'https://api.subq.ai';
const DEAD_MS = 6 * 3600e3; // try a spent key again after 6 h, in case it was topped up

let keys, active = 0, dead = null; // dead: { keyIndex: retryAtMs }

const json = (o, status = 200) => Response.json(o, { status, headers: { 'access-control-allow-origin': '*' } });
const fail = (status, message, type) => json({ error: { message, type } }, status);

async function same(a, b) {
	const h = (s) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
	const [x, y] = await Promise.all([h(a), h(b)]);
	return crypto.subtle.timingSafeEqual(x, y);
}

// SubQ refuses any temperature but 1 and reasoning_effort "none"
function normalize(text) {
	try {
		const o = JSON.parse(text);
		if (o.temperature !== undefined && o.temperature !== 1) delete o.temperature;
		if (o.reasoning_effort === 'none') delete o.reasoning_effort;
		return JSON.stringify(o);
	} catch {
		return text;
	}
}

// how long to rest a key after this answer; 0 = the answer belongs to the caller
function rest_ms(status, body) {
	if (status === 402 || status === 401 || /insufficient_(credits|quota)|out of credits|invalid_api_key/i.test(body)) return DEAD_MS;
	if (status === 429) return /model_rejected_request/.test(body) ? 10e3 : 60e3 - (Date.now() % 60e3) + 500;
	return status >= 500 ? 5e3 : 0;
}

export default {
	async fetch(req, env, ctx) {
		if (req.method === 'OPTIONS') return new Response(null, { headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST' } });
		const url = new URL(req.url);
		if (!(await same(req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '', env.TOKEN))) return fail(401, 'wrong or missing token', 'invalid_api_key');

		keys ??= env.KEYS.split(/\s+/).filter(Boolean);
		dead ??= (await env.STATE.get('dead', 'json')) ?? {};
		const now = Date.now();
		const up = (i) => !(dead[i] > now);

		if (url.pathname === '/status') return json({ keys: keys.length, ok: keys.filter((_, i) => up(i)).length, active });
		if (!url.pathname.startsWith('/v1/')) return fail(404, 'use /v1/chat/completions or /v1/models', 'not_found');

		const body = req.method === 'POST' ? normalize(await req.text()) : undefined;
		// healthy keys first, starting from the one in use; resting ones only if nothing else is left
		const order = keys.map((_, n) => (active + n) % keys.length).sort((a, b) => up(b) - up(a));
		let last, faults = 0;
		for (const i of order) {
			let res;
			try {
				res = await fetch(UPSTREAM + url.pathname + url.search, {
					method: req.method, body, signal: req.signal,
					headers: { authorization: `Bearer ${keys[i]}`, 'content-type': 'application/json', accept: req.headers.get('accept') ?? '*/*' }
				});
			} catch (e) {
				if (req.signal.aborted) return new Response(null, { status: 499 });
				last = fail(502, `subq unreachable: ${e.message}`, 'upstream_error');
				if (++faults > 1) break;
				continue;
			}
			if (res.ok) {
				active = i;
				const out = new Headers({ 'content-type': res.headers.get('content-type') ?? 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
				return new Response(res.body, { status: res.status, headers: out });
			}
			const text = await res.text();
			last = new Response(text, { status: res.status, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
			const ms = rest_ms(res.status, text);
			if (!ms) return last;
			dead[i] = now + ms;
			if (ms === DEAD_MS) ctx.waitUntil(env.STATE.put('dead', JSON.stringify(dead)));
			if (res.status >= 500 && ++faults > 1) break;
		}
		return last;
	}
};
