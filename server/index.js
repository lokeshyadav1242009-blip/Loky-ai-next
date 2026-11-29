import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { config, isConfigured } from './config.js';
import { AppError, errors } from './errors.js';
import { streamChat } from './providers.js';
import {
  DEFAULT_CONTEXT_TOKENS,
  selectWindow,
  conversationTokens,
  normalizeSummaryInput,
  summaryBlock,
  validateSummaryRequest,
  buildSummaryMessages,
  SUMMARY_SYSTEM_PROMPT,
  normalizeSummary,
} from './context.js';
import { validateChatRequest } from './validate.js';
import { createRateLimiter, rateLimitMiddleware } from './rateLimit.js';
import { createAdminRouter } from './admin.js';
import { requireAuth } from './auth.js';
import { historyBlock, normalizeHistoryInput } from './history.js';
import { isMaintenanceOn, maintenanceSnapshot } from './maintenance.js';
import { parseSuperAdminIds, SUPER_ADMIN_ENV } from './superadmin.js';
import { isAssetPath } from './asset-path.js';
import { createMemoryRouter, bearerToken } from './memory-routes.js';
import { memoryBlockForRequest } from './memory.js';
import { scheduleMemoryExtraction } from './memory-extract.js';


const AI_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function saveAiChatTurn({ userId, conversationId, messages, reply }) {
  if (!userId || !AI_UUID_RE.test(String(conversationId || ''))) return;
  if (!config.supabase?.configured || !config.serviceRole?.configured) return;

  const baseUrl = config.supabase.url.replace(/\/+$/, '');
  const headers = {
    apikey: config.serviceRole.key,
    Authorization: `Bearer ${config.serviceRole.key}`,
    'Content-Type': 'application/json',
  };

  async function dbRequest(path, options = {}) {
    return fetch(`${baseUrl}/rest/v1/${path}`, {
      ...options,
      headers: { ...headers, ...options.headers },
    });
  }
const consentCheck = await dbRequest(
    `ai_chat_review_consents?select=user_id&user_id=eq.${encodeURIComponent(userId)}&revoked_at=is.null&limit=1`,
  );

  if (!consentCheck.ok) return;

  const activeConsent = await consentCheck.json();
  if (!Array.isArray(activeConsent) || activeConsent.length === 0) return;

  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) return;

  const userContent = String(lastUser.content ?? '').trim();
  if (!userContent || !reply.trim()) return;

  const conversationPath =
    `ai_chat_conversations?select=id,user_id` +
    `&id=eq.${encodeURIComponent(conversationId)}&limit=1`;

  const lookup = await dbRequest(conversationPath);
  if (!lookup.ok) throw new Error('AI conversation lookup failed.');

  const existing = (await lookup.json())[0];

  if (existing && existing.user_id !== userId) {
    throw new Error('AI conversation ownership check failed.');
  }

  if (!existing) {
    const created = await dbRequest('ai_chat_conversations', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify([{
        id: conversationId,
        user_id: userId,
        title: userContent.slice(0, 70) || 'New Chat',
      }]),
    });

    if (!created.ok) throw new Error('AI conversation creation failed.');
  }

  const requestId = globalThis.crypto.randomUUID();

  const saved = await dbRequest('ai_chat_messages', {
    method: 'POST',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify([
      {
        conversation_id: conversationId,
        request_id: requestId,
        role: 'user',
        content: userContent,
      },
      {
        conversation_id: conversationId,
        request_id: requestId,
        role: 'assistant',
        content: reply,
      },
    ]),
  });

  if (!saved.ok) throw new Error('AI messages could not be saved.');

  const updated = await dbRequest(
    `ai_chat_conversations?id=eq.${encodeURIComponent(conversationId)}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ updated_at: new Date().toISOString() }),
    },
  );

  if (!updated.ok) throw new Error('AI conversation timestamp update failed.');
}


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');

const app = express();

// Behind the platform's reverse proxy: trust one hop so req.ip is the client.
app.set('trust proxy', 1);
app.disable('x-powered-by');

/* ----------------------------- baseline headers ---------------------------- */
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      // Supabase Storage serves signed media from the project origin, and blob:
      // covers the local preview of a file chosen but not yet uploaded.
      "img-src 'self' data: blob: https://jqnzfuimnkghwqccyosw.supabase.co",
      "media-src 'self' blob: https://jqnzfuimnkghwqccyosw.supabase.co",
      "font-src 'self' data:",
      // Mini Chat talks to Supabase Auth + PostgREST directly from the browser.
      // One origin covers both; nothing else is opened up.
      "connect-src 'self' https://jqnzfuimnkghwqccyosw.supabase.co",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'self'",
    ].join('; '),
  );
  next();
});

// Larger than a plain text body because /api/chat accepts up to four inline
// base64 images per message (each capped in server/validate.js). The JSON
// parser limit is only the outer envelope; per-image limits do the real work.
app.use(express.json({ limit: '12mb' }));

/* --------------------------------- routes --------------------------------- */

const startedAt = Date.now();

/**
 * Public, secret-free runtime info. The browser uses this to show the active
 * model and to warn early when the server has no API key configured.
 * NOTE: only ever expose a boolean for the key - never the value.
 */
import { probeAuthHost } from './auth-probe.js';

app.get('/api/health', async (req, res) => {
  const ready = isConfigured(config);
  // Session verification depends on the Supabase Auth host resolving. Report it
  // so a paused project or a stale project ref is visible here instead of only
  // showing up as an unexplained 503 from the chat endpoint.
  const authVerification = await probeAuthHost(config.supabase);
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'unconfigured',
    provider: config.providerLabel,
    providerId: config.provider,
    model: config.model,
    streaming: true,
    configured: ready,
    missing: ready ? [] : missingSettings(config),
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    authVerification,
    maintenance: maintenanceSnapshot(),
    // Whether the owner UUID is configured. The UUID itself is never returned.
    superAdmin: { configured: parseSuperAdminIds(process.env[SUPER_ADMIN_ENV]).length > 0 },
    limits: {
      rateLimitMax: config.limits.rateLimitMax,
      rateLimitWindowMs: config.limits.rateLimitWindowMs,
      maxInputChars: config.limits.maxInputChars,
    },
  });
});

/**
 * Public browser bootstrap for Mini Chat.
 *
 * The Supabase client needs the project URL and a publishable (anon) key before
 * it can sign a user in. Both are public by design: they ship to every browser
 * and are protected by RLS, not by secrecy. This handler therefore returns ONLY
 * those two values. The service-role key is never read into server/config.js at
 * all, so it cannot leak here even by mistake - see loadSupabase().
 */
app.get('/api/supabase-config', (req, res) => {
  // Per-deploy value; never let a proxy cache it.
  res.setHeader('Cache-Control', 'no-store');
  const { url, key, configured } = config.supabase;
  if (!configured) {
    return res.status(503).json({
      error: {
        code: 'supabase_not_configured',
        message: 'Mini Chat is not configured on this server yet.',
        hint: 'Set SUPABASE_URL and SUPABASE_ANON_KEY in the server environment, then restart.',
        retryable: false,
      },
    });
  }
  return res.json({ url, anonKey: key, configured: true });
});

/**
 * GET /admin
 *
 * Deep link for the dashboard. This serves the ordinary app shell, which holds
 * no admin data: the browser then asks /api/admin/session and the SERVER
 * decides. A normal user is shown the Access Denied view and never the panel,
 * and every /api/admin/* call they make still returns 403.
 */
app.get('/admin', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.use('/api/admin', createAdminRouter());

// LOKY MEMORY: per-user rows read and written with the caller's own token, so
// PostgREST RLS is the boundary. Mounted after requireAuth inside the router.
app.use('/api/memories', createMemoryRouter());
app.post('/api/ai-chat-review-consent', requireAuth, async (req, res) => {
  try {
    if (!req.authUser?.id) {
      return res.status(401).json({ error: 'Sign in required.' });
    }

    if (!config.supabase?.configured || !config.serviceRole?.configured) {
      return res.status(503).json({ error: 'Database unavailable.' });
    }

    const key = config.serviceRole.key;
    const response = await fetch(
      `${config.supabase.url}/rest/v1/ai_chat_review_consents?on_conflict=user_id`,
      {
        method: 'POST',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=minimal',
        },
        body: JSON.stringify({
          user_id: req.authUser.id,
          consented_at: new Date().toISOString(),
          revoked_at: null,
          policy_version: 'v1',
        }),
      }
    );

    if (!response.ok) {
      return res.status(502).json({ error: 'Could not save permission.' });
    }

    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Consent save failed.' });
  }
});

app.get('/api/ai-chat-review-consent-status', requireAuth, async (req, res) => {
  try {
    if (!req.authUser?.id) {
      return res.status(401).json({ error: 'Sign in required.' });
    }

    if (!config.supabase?.configured || !config.serviceRole?.configured) {
      return res.status(503).json({ error: 'Database unavailable.' });
    }

    const key = config.serviceRole.key;
    const response = await fetch(
      `${config.supabase.url}/rest/v1/ai_chat_review_consents?select=user_id&user_id=eq.${encodeURIComponent(req.authUser.id)}&revoked_at=is.null&limit=1`,
      {
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
        },
      }
    );

    if (!response.ok) {
      return res.status(502).json({ error: 'Consent check failed.' });
    }

    const rows = await response.json();
    res.json({
      consented: Array.isArray(rows) && rows.length > 0,
    });
  } catch {
    res.status(500).json({ error: 'Consent status unavailable.' });
  }
});
app.post('/api/ai-chat-review-revoke', requireAuth, async (req, res) => {
  try {
    if (!req.authUser?.id) {
      return res.status(401).json({ error: 'Sign in required.' });
    }

    if (!config.supabase?.configured || !config.serviceRole?.configured) {
      return res.status(503).json({ error: 'Database unavailable.' });
    }

    const key = config.serviceRole.key;
    const response = await fetch(
      `${config.supabase.url}/rest/v1/ai_chat_review_consents?user_id=eq.${encodeURIComponent(req.authUser.id)}`,
      {
        method: 'PATCH',
        headers: {
          apikey: key,
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        },
        body: JSON.stringify({
          revoked_at: new Date().toISOString(),
        }),
      }
    );

    if (!response.ok) {
      return res.status(502).json({ error: 'Could not revoke permission.' });
    }

    res.json({ ok: true });
  } catch {
    res.status(500).json({ error: 'Permission revocation failed.' });
  }
});
const limiter = createRateLimiter({
  max: config.limits.rateLimitMax,
  windowMs: config.limits.rateLimitWindowMs,
});
limiter.windowMs = config.limits.rateLimitWindowMs;

/**
 * POST /api/summarize  ->  { summary, chars }
 *
 * Compresses older turns into a rolling summary so a conversation can keep going
 * past the model's context window. Runs server-side, so the provider key never
 * reaches the browser, and it is a separate call so it never delays a reply.
 */
app.post('/api/summarize', rateLimitMiddleware(limiter), requireAuth, async (req, res) => {
  if (!isConfigured(config)) {
    return sendError(res, errors.notConfigured(missingSettings(config).join(' and ')));
  }

  const { messages, previousSummary, error } = validateSummaryRequest(req.body, config.limits);
  if (error) return sendError(res, errors.badRequest(error));

  let text = '';
  try {
    for await (const delta of streamChat(
      config,
      buildSummaryMessages(messages, previousSummary),
      // One retry is enough here: a summary is helpful, never critical, and a
      // long backoff would stall the user's next message.
      { systemExtra: SUMMARY_SYSTEM_PROMPT, maxAttempts: 2 },
    )) {
      text += delta;
    }
  } catch (error) {
    return sendError(res, error instanceof AppError ? error : errors.internal());
  }

  const summary = normalizeSummary(text);
  if (!summary) {
    return sendError(res, errors.upstreamError('The summariser returned an empty summary.'));
  }
  return res.json({ summary, chars: summary.length });
});

/**
 * POST /api/chat  ->  text/event-stream
 *
 * Events:
 *   data: {"type":"meta",  model, provider}      once, before any tokens
 *   data: {"type":"delta",  text}                once per token batch
 *   data: {"type":"error",  code, message, hint, retryAfter}
 *   data: {"type":"done",  aborted}              final event on success
 */
app.post('/api/chat', rateLimitMiddleware(limiter), requireAuth, async (req, res) => {
  // 0. Maintenance mode pauses the assistant without calling the provider.
  if (isMaintenanceOn()) {
    return res.status(503).json({
      error: {
        code: 'maintenance',
        message: 'LOKY AI is briefly paused for maintenance. Please try again shortly.',
        retryable: true,
      },
    });
  }

  // 1. Fail fast with a helpful message when the server is not configured.
  if (!isConfigured(config)) {
    const missing = missingSettings(config);
    return res.status(503).json({
      error: {
        code: 'ai_not_configured',
        message: 'The AI service is not configured on this server yet.',
        hint: `Set ${missing.join(' and ')} in the server environment, then restart. See README.md for setup.`,
        retryable: false,
      },
    });
  }

  // 2. Validate the conversation before touching the provider.
  let messages;
  try {
    messages = validateChatRequest(req.body, config.limits);
  } catch (error) {
    return sendError(res, error);
  }

  // 2b. TOKEN-AWARE WINDOW.
  //     The browser keeps the complete history for display and sends a rolling
  //     summary for anything older, so the model sees a bounded window while the
  //     user loses nothing. Trimming by tokens (not message count) is what lets a
  //     conversation run past the context limit without failing.
  const clientSummary = normalizeSummaryInput(req.body?.summary);
  const budget = config.limits?.contextTokens ?? DEFAULT_CONTEXT_TOKENS;
  const windowed = selectWindow(messages, budget);
  messages = windowed.recent;
  const contextMeta = {
    tokens: conversationTokens(messages),
    budget,
    trimmed: windowed.trimmed,
    summaryUsed: Boolean(clientSummary),
    dropped: windowed.older.length,
  };

  // 3. LOKY MEMORY: attach only the notes that match this question. Memory is a
  //    bonus, never a dependency - any failure simply answers without it.
  const authToken = bearerToken(req);
  let systemExtra = '';
  try {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    const question = typeof lastUser?.content === 'string' ? lastUser.content : '';
    systemExtra = await memoryBlockForRequest({
      config,
      token: authToken,
      question,
    });
  } catch {
    systemExtra = '';
  }

  // Older turns are represented by the rolling summary. When the window was
  // trimmed without one, say so explicitly, otherwise the model assumes the
  // conversation simply started and asks the user to repeat themselves.
  const trimNote =
    windowed.trimmed && !clientSummary
      ? 'Earlier messages were shortened for length. Continue from the recent messages without restarting the discussion.'
      : '';
  // Earlier conversations belong to the browser, so they arrive with the
  // request. Without this the model only ever saw the current chat and told
  // users their previous chats were not saved.
  const priorHistory = historyBlock(normalizeHistoryInput(req.body?.history));
  systemExtra = [summaryBlock(clientSummary), systemExtra, priorHistory, trimNote]
    .filter(Boolean)
    .join('\n\n');

  // 4. Open the SSE stream and pipe tokens through.
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // Stops nginx buffering the stream when self-hosting.
    'X-Accel-Buffering': 'no',
  });

  const send = (payload) => {
    if (res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  // Heartbeat keeps intermediaries from closing an idle stream.
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 15000);

  const abortController = new AbortController();
  res.on('close', () => {
    clearInterval(heartbeat);
    if (!res.writableEnded) abortController.abort();
  });

  send({
    type: 'meta',
    model: config.model,
    provider: config.providerLabel,
  });

  let aborted = false;
  let streamCompleted = false;
  let replyText = '';
  try {
    for await (const delta of streamChat(config, messages, {
      signal: abortController.signal,
      systemExtra,
    })) {
      replyText += delta;
      send({ type: 'delta', text: delta });
    }
    streamCompleted = true;
  } catch (error) {
    if (abortController.signal.aborted) {
      aborted = true;
    } else {
      const appError = error instanceof AppError ? error : errors.internal();
      if (!(error instanceof AppError)) {
        console.error('[chat] unexpected error:', error?.message);
      } else {
        console.warn(`[chat] ${appError.code}: ${appError.message}`);
      }
      send({ type: 'error', ...appError.toJSON().error });
    }
  } finally {
    clearInterval(heartbeat);
    if (!aborted && !res.writableEnded) {
      send({ type: 'done', aborted: false });
      res.end();
    } else if (!res.writableEnded) {
      res.end();
    }

        if (streamCompleted && !aborted && replyText.trim() && req.authUser?.id) {
      try {
        await saveAiChatTurn({
          userId: req.authUser.id,
          conversationId: req.body?.conversationId,
          messages,
          reply: replyText,
        });
      } catch (error) {
        console.warn('[chat] AI chat persistence failed:', error?.message);
      }
    }
    // 5. LOKY MEMORY: learn from the finished turn. This runs after the answer
    //    has been flushed, so extraction can never add latency to a reply, and
    //    it is fire-and-forget: a failure is logged inside the pipeline and the
    //    chat response is already complete.
    if (!aborted && replyText.trim()) {
      scheduleMemoryExtraction({
        config,
        token: authToken,
        messages,
        reply: replyText,
        conversationId: req.body?.conversationId,
        log: (message, detail) =>
          console.warn(message, detail === undefined ? '' : detail),
      });
    }
  }
});

/* ------------------------------- static site ------------------------------ */

app.use(
  express.static(publicDir, {
    etag: true,
    maxAge: '1h',
    setHeaders(res, filePath) {
      // HTML, CSS and JS carry the app's behaviour, so they must revalidate on
      // every load. A one-hour max-age previously left phones running a stale
      // stylesheet or script after a fix shipped, which looked like the fix had
      // never deployed. Images and other assets keep the cacheable max-age.
      if (/\.(html|css|js)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  }),
);

// SPA-ish fallback for unknown non-API GET routes.
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  // Asset-looking paths must 404 instead of falling back to the shell. Serving
  // index.html for a missing .css/.js hands the browser HTML labelled
  // text/html, which `nosniff` then rejects: the page renders unstyled and no
  // script runs, so the auth gate sits on "Checking your session…" forever.
  // A real 404 makes the missing file obvious instead of looking like a broken UI.
  if (isAssetPath(req.path)) {
    return res.status(404).type('text/plain').send('Not found');
  }
  return res.sendFile(path.join(publicDir, 'index.html'));
});

/* ----------------------------- error handling ---------------------------- */

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return sendError(res, errors.badRequest(`Unknown endpoint ${req.method} ${req.path}.`));
  }
  return res.status(404).send('Not found');
});

// eslint-disable-next-line no-unused-vars -- Express needs 4 args here.
app.use((error, req, res, next) => {
  if (error?.type === 'entity.too.large') {
    return sendError(
      res,
      errors.tooLarge('That request was too large.', 'Send a shorter conversation.'),
    );
  }
  if (error instanceof SyntaxError && 'body' in error) {
    return sendError(res, errors.badRequest('The request body was not valid JSON.'));
  }
  console.error('[server] unhandled error:', error?.message);
  return sendError(res, errors.internal());
});

function sendError(res, error) {
  const appError = error instanceof AppError ? error : errors.internal();
  if (res.headersSent) {
    // Already streaming - emit an error event and close.
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', ...appError.toJSON().error })}\n\n`);
      res.end();
    }
    return undefined;
  }
  if (appError.retryAfter) res.setHeader('Retry-After', String(appError.retryAfter));
  return res.status(appError.status).json(appError.toJSON());
}

function missingSettings(cfg) {
  const missing = [];
  if (!cfg.apiKey && cfg.requiresApiKey) missing.push('AI_API_KEY');
  if (!cfg.baseUrl) missing.push('AI_BASE_URL');
  if (!cfg.model) missing.push('AI_MODEL');
  return missing.length > 0 ? missing : ['AI_API_KEY'];
}

/* --------------------------------- startup -------------------------------- */

const { port, host } = config.server;

if (process.env.NODE_ENV !== 'test') {
  const server = app.listen(port, host, () => {
    const ready = isConfigured(config);
    console.log(`LOKY AI Next running on http://${host}:${port}`);
    console.log(`Provider: ${config.providerLabel} (${config.provider}) - model: ${config.model}`);
    if (!ready) {
      console.warn(
        `[warn] AI provider not configured - missing ${missingSettings(config).join(', ')}. ` +
          'The UI will explain this instead of failing silently.',
      );
    }

    // Name the authentication root cause in the log at boot, instead of leaving
    // it to be reconstructed from user reports. Only public project data (host
    // and ref) is printed - never the key.
    probeAuthHost(config.supabase)
      .then((verification) => {
        if (!verification || verification.reachable !== false) return;
        const where = verification.projectRef
          ? `project ${verification.projectRef} at ${verification.host}`
          : verification.host;
        console.warn(
          `[warn] Supabase Auth unreachable (${where}): ${verification.reason}. ` +
            'Sign-in will fail until this is resolved.',
        );
        if (verification.cause === 'project_missing') {
          console.warn(
            '[warn] That project host does not resolve in DNS, so the project was deleted or replaced. ' +
              'Restore or recreate it, point SUPABASE_URL and SUPABASE_ANON_KEY at it, then redeploy.',
          );
        }
      })
      .catch(() => {
        /* the probe never throws; never let logging block startup */
      });
  });

  const shutdown = (signal) => {
    console.log(`\n${signal} received, shutting down.`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

export { app, missingSettings };
