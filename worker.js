/**
 * Ephemeral Dashboard Worker
 *
 * General-purpose dashboard backend. Skills and agents push temporary
 * content cards via API; cards live in KV with optional expiry.
 *
 * KV layout:
 *   card:{id}    — full card object
 *   cards:index  — array of card metadata [{id, type, title, subtitle, created_at, updated_at, expires_at}]
 */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

function error(message, status = 400) {
  return json({ error: message }, status);
}

// ---------------------------------------------------------------------------
// Index helpers
// ---------------------------------------------------------------------------

async function getIndex(kv) {
  const raw = await kv.get('cards:index', 'json');
  return Array.isArray(raw) ? raw : [];
}

async function putIndex(kv, index) {
  await kv.put('cards:index', JSON.stringify(index));
}

/** Remove expired entries from the index and delete their KV keys. */
async function pruneExpired(kv, index) {
  const now = new Date().toISOString();
  const alive = [];
  const expired = [];

  for (const entry of index) {
    if (entry.expires_at && entry.expires_at < now) {
      expired.push(entry.id);
    } else {
      alive.push(entry);
    }
  }

  if (expired.length > 0) {
    await Promise.all([
      ...expired.map((id) => kv.delete(`card:${id}`)),
      putIndex(kv, alive),
    ]);
  }

  return alive;
}

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function handleListCards(kv, url) {
  let index = await getIndex(kv);
  index = await pruneExpired(kv, index);

  const typeFilter = url.searchParams.get('type');
  if (typeFilter) {
    index = index.filter((c) => c.type === typeFilter);
  }

  return json(index);
}

async function handleGetCard(kv, id) {
  const card = await kv.get(`card:${id}`, 'json');
  if (!card) return error('Card not found', 404);

  // Check expiry
  if (card.expires_at && card.expires_at < new Date().toISOString()) {
    // Lazy cleanup
    const index = await getIndex(kv);
    await Promise.all([
      kv.delete(`card:${id}`),
      putIndex(kv, index.filter((c) => c.id !== id)),
    ]);
    return error('Card not found', 404);
  }

  return json(card);
}

async function handleGetCardData(kv, id) {
  const card = await kv.get(`card:${id}`, 'json');
  if (!card) return error('Card not found', 404);

  if (card.expires_at && card.expires_at < new Date().toISOString()) {
    const index = await getIndex(kv);
    await Promise.all([
      kv.delete(`card:${id}`),
      putIndex(kv, index.filter((c) => c.id !== id)),
    ]);
    return error('Card not found', 404);
  }

  return json(card.data ?? {});
}

async function handleCreateCard(kv, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid JSON body');
  }

  const { id, type, title, subtitle, data, expires_at } = body;

  if (!id || !type || !title) {
    return error('Missing required fields: id, type, title');
  }

  // Check for duplicate
  const index = await getIndex(kv);
  if (index.some((c) => c.id === id)) {
    return error('Card with this id already exists', 409);
  }

  const now = new Date().toISOString();

  const card = {
    id,
    type,
    title,
    subtitle: subtitle ?? '',
    data: data ?? {},
    created_at: now,
    updated_at: now,
    expires_at: expires_at ?? null,
  };

  const meta = {
    id: card.id,
    type: card.type,
    title: card.title,
    subtitle: card.subtitle,
    created_at: card.created_at,
    updated_at: card.updated_at,
    expires_at: card.expires_at,
  };

  await Promise.all([
    kv.put(`card:${id}`, JSON.stringify(card)),
    putIndex(kv, [...index, meta]),
  ]);

  return json(card, 201);
}

async function handleUpdateCard(kv, id, request) {
  const existing = await kv.get(`card:${id}`, 'json');
  if (!existing) return error('Card not found', 404);

  let body;
  try {
    body = await request.json();
  } catch {
    return error('Invalid JSON body');
  }

  const now = new Date().toISOString();

  // Merge allowed fields
  if (body.title !== undefined) existing.title = body.title;
  if (body.subtitle !== undefined) existing.subtitle = body.subtitle;
  if (body.type !== undefined) existing.type = body.type;
  if (body.data !== undefined) existing.data = body.data;
  if (body.expires_at !== undefined) existing.expires_at = body.expires_at;
  existing.updated_at = now;

  // Update index
  const index = await getIndex(kv);
  const updatedIndex = index.map((entry) => {
    if (entry.id !== id) return entry;
    return {
      id: existing.id,
      type: existing.type,
      title: existing.title,
      subtitle: existing.subtitle,
      created_at: existing.created_at,
      updated_at: existing.updated_at,
      expires_at: existing.expires_at,
    };
  });

  await Promise.all([
    kv.put(`card:${id}`, JSON.stringify(existing)),
    putIndex(kv, updatedIndex),
  ]);

  return json(existing);
}

async function handleDeleteCard(kv, id) {
  const existing = await kv.get(`card:${id}`, 'json');
  if (!existing) return error('Card not found', 404);

  const index = await getIndex(kv);

  await Promise.all([
    kv.delete(`card:${id}`),
    putIndex(kv, index.filter((c) => c.id !== id)),
  ]);

  return json({ deleted: id });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const kv = env.DASHBOARD_DATA;

    // GET /api/cards
    if (method === 'GET' && path === '/api/cards') {
      return handleListCards(kv, url);
    }

    // POST /api/cards
    if (method === 'POST' && path === '/api/cards') {
      return handleCreateCard(kv, request);
    }

    // Routes with :id
    const cardDataMatch = path.match(/^\/api\/cards\/([^/]+)\/data$/);
    if (cardDataMatch && method === 'GET') {
      return handleGetCardData(kv, decodeURIComponent(cardDataMatch[1]));
    }

    const cardMatch = path.match(/^\/api\/cards\/([^/]+)$/);
    if (cardMatch) {
      const id = decodeURIComponent(cardMatch[1]);

      if (method === 'GET') return handleGetCard(kv, id);
      if (method === 'PATCH') return handleUpdateCard(kv, id, request);
      if (method === 'DELETE') return handleDeleteCard(kv, id);
    }

    return error('Not found', 404);
  },
};
