'use strict';
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const { hash, normalizePhone, isPlainObject } = require('./domain');

function requestOrigin(req, env = process.env) {
  return (env.VERCEL ? 'https' : req.protocol) + '://' + String(req.headers.host || 'localhost');
}

function clientIp(req, env = process.env) {
  let raw = '';
  if (env.VERCEL) {
    raw = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'] || '');
  } else if (env.TRUST_PROXY === 'true') {
    raw = String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '');
  } else {
    raw = String(req.socket?.remoteAddress || '');
  }
  const ip = raw.split(',')[0].trim().replace(/^::ffff:/, '');
  return isIP(ip) ? ip : '';
}

function verifySameOrigin(req, env = process.env, { requireOrigin = false } = {}) {
  const origin = req.headers.origin;
  const expected = requestOrigin(req, env);
  if (requireOrigin && !origin) {
    throw Object.assign(new Error('ORIGIN_REQUIRED'), { status: 403 });
  }
  if (origin && origin !== expected) {
    throw Object.assign(new Error('ORIGIN_NOT_ALLOWED'), { status: 403 });
  }
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && !['same-origin', 'none'].includes(fetchSite.toLowerCase())) {
    throw Object.assign(new Error('CROSS_SITE_NOT_ALLOWED'), { status: 403 });
  }
}

function hasLeadingZeroBits(bytes, bits) {
  if (bits <= 0) return true;
  const fullBytes = bits >> 3;
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== 0) return false;
  }
  const rem = bits & 7;
  if (rem === 0) return true;
  return (bytes[fullBytes] >> (8 - rem)) === 0;
}

function solvePow(challengeToken, normalizedPhone, difficulty) {
  let nonce = 0;
  const prefix = challengeToken + ':' + normalizedPhone + ':';
  while (true) {
    const digest = crypto.createHash('sha256').update(prefix + nonce).digest();
    if (hasLeadingZeroBits(digest, difficulty)) return String(nonce);
    nonce++;
  }
}

function createSecurity({ db, env = process.env, fetcher = fetch, now = () => new Date() }) {
  const hmacKey = crypto
    .createHash('sha256')
    .update('arena-order-challenge-v1:' + (env.ORDER_HMAC_SECRET || env.CRON_SECRET || env.DATABASE_URL || env.NOEST_API_TOKEN || 'arena-local-dev-secret'))
    .digest();

  const intEnv = (name, fallback) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
  };

  const powDifficulty = () => Math.min(22, intEnv('ORDER_POW_DIFFICULTY', 13));
  const challengeTtlSec = () => Math.max(60, intEnv('ORDER_CHALLENGE_TTL_SEC', 1800));
  const ipHashFor = ip => hash('ip-v1:' + (ip || 'unknown')).slice(0, 24);
  const phoneHashFor = phone => hash('phone-v1:' + phone).slice(0, 24);

  function signPayload(payloadB64) {
    return crypto.createHmac('sha256', hmacKey).update(payloadB64).digest('base64url');
  }

  function issueChallenge(ip) {
    const nowSec = Math.floor(now().getTime() / 1000);
    const orderId = crypto.randomUUID();
    const difficulty = powDifficulty();
    const expiresAt = nowSec + challengeTtlSec();
    const payload = {
      id: orderId,
      iat: nowSec,
      exp: expiresAt,
      iph: ipHashFor(ip),
      dif: difficulty
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const challengeToken = payloadB64 + '.' + signPayload(payloadB64);
    return {
      orderId,
      challengeToken,
      difficulty,
      expiresAt: new Date(expiresAt * 1000).toISOString(),
      ...(env.TURNSTILE_SITE_KEY ? { turnstileSiteKey: env.TURNSTILE_SITE_KEY } : {})
    };
  }

  async function verifyTurnstile(token, ip) {
    if (!env.TURNSTILE_SECRET_KEY) return;
    if (typeof token !== 'string' || !token.trim() || token.length > 4096) {
      throw Object.assign(new Error('TURNSTILE_REQUIRED'), { status: 403 });
    }
    let outcome;
    try {
      const params = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token.trim() });
      if (ip) params.set('remoteip', ip);
      const res = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        signal: AbortSignal.timeout(8000)
      });
      outcome = await res.json();
    } catch {
      throw Object.assign(new Error('TURNSTILE_VERIFICATION_FAILED'), { status: 503 });
    }
    if (!outcome || outcome.success !== true) {
      throw Object.assign(new Error('TURNSTILE_REJECTED'), { status: 403 });
    }
  }

  async function verifyOrderChallenge(body, ip) {
    if (!isPlainObject(body)) {
      throw Object.assign(new Error('INVALID_BODY'), { status: 400 });
    }
    if (typeof body.website === 'string' && body.website.trim() !== '') {
      throw Object.assign(new Error('CHALLENGE_FAILED'), { status: 403 });
    }
    const token = body.challengeToken;
    const nonce = body.powNonce;
    if (typeof token !== 'string' || token.length < 32 || token.length > 1024 || typeof nonce !== 'string' || !/^\d{1,20}$/.test(nonce)) {
      throw Object.assign(new Error('CHALLENGE_REQUIRED'), { status: 403 });
    }
    const dot = token.indexOf('.');
    if (dot <= 0 || token.indexOf('.', dot + 1) !== -1) {
      throw Object.assign(new Error('INVALID_CHALLENGE'), { status: 403 });
    }
    const payloadB64 = token.slice(0, dot);
    const sigB64 = token.slice(dot + 1);
    const expectedSig = Buffer.from(signPayload(payloadB64));
    const suppliedSig = Buffer.from(sigB64);
    if (suppliedSig.length !== expectedSig.length || !crypto.timingSafeEqual(suppliedSig, expectedSig)) {
      throw Object.assign(new Error('INVALID_CHALLENGE'), { status: 403 });
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      throw Object.assign(new Error('INVALID_CHALLENGE'), { status: 403 });
    }
    const nowSec = Math.floor(now().getTime() / 1000);
    if (
      !isPlainObject(payload) ||
      typeof payload.id !== 'string' ||
      typeof payload.exp !== 'number' ||
      typeof payload.iat !== 'number' ||
      typeof payload.dif !== 'number' ||
      payload.exp < nowSec ||
      payload.iat > nowSec + 60 ||
      payload.iph !== ipHashFor(ip) ||
      payload.dif < powDifficulty()
    ) {
      throw Object.assign(new Error('CHALLENGE_EXPIRED_OR_INVALID'), { status: 403 });
    }
    if (body.idempotencyKey !== undefined && body.idempotencyKey !== payload.id) {
      throw Object.assign(new Error('ORDER_ID_MISMATCH'), { status: 403 });
    }
    const normalizedPhone = normalizePhone(body.phone);
    if (!normalizedPhone) {
      throw Object.assign(new Error('INVALID_ORDER'), { status: 422, field: 'phone' });
    }
    const digest = crypto.createHash('sha256').update(token + ':' + normalizedPhone + ':' + nonce).digest();
    if (!hasLeadingZeroBits(digest, payload.dif)) {
      throw Object.assign(new Error('POW_INVALID'), { status: 403 });
    }
    await verifyTurnstile(body.turnstileToken, ip);
    return payload.id;
  }

  async function recordSpikeAlert(scope, subjectHash, currentTime) {
    const hourBucket = Math.floor(currentTime.getTime() / 3600000);
    const alertKey = scope + ':' + subjectHash + ':' + hourBucket;
    const [alert] = await db.query(
      `INSERT INTO security_rate_alerts(alert_key, scope, subject_hash, blocked_count, first_triggered_at, last_triggered_at)
       VALUES($1, $2, $3, 1, $4, $4)
       ON CONFLICT(alert_key) DO UPDATE
       SET blocked_count = security_rate_alerts.blocked_count + 1,
           last_triggered_at = excluded.last_triggered_at
       RETURNING blocked_count, notified_at`,
      [alertKey, scope, subjectHash, currentTime]
    );
    const blockedCount = Number(alert?.blocked_count || 1);
    const threshold = Math.max(1, intEnv('ALERT_SPIKE_THRESHOLD', 3));
    if (blockedCount === 1 || blockedCount === threshold || blockedCount % 10 === 0) {
      console.warn('[security] ORDER_RATE_SPIKE', JSON.stringify({ scope, subject: subjectHash.slice(0, 12), blockedCount }));
    }
    if (env.ALERT_WEBHOOK_URL && blockedCount >= threshold && !alert?.notified_at) {
      const [claimed] = await db.query(
        'UPDATE security_rate_alerts SET notified_at = $2 WHERE alert_key = $1 AND notified_at IS NULL RETURNING alert_key',
        [alertKey, currentTime]
      );
      if (claimed) {
        fetcher(env.ALERT_WEBHOOK_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: 'ORDER_RATE_SPIKE',
            scope,
            subjectHash: subjectHash.slice(0, 12),
            blockedCount,
            triggeredAt: currentTime.toISOString()
          }),
          signal: AbortSignal.timeout(5000)
        }).catch(() => console.error('[security] ALERT_WEBHOOK_FAILED'));
      }
    }
  }

  async function consumeBucket(scope, subjectHash, capacity, windowSec) {
    if (!db || capacity <= 0) return;
    const currentTime = now();
    const bucketKey = scope + ':' + subjectHash;
    const [row] = await db.query(
      `INSERT INTO rate_limit_buckets(bucket_key, scope, subject_hash, tokens, last_allowed, updated_at)
       VALUES($1, $2, $3, $5::float8 - 1.0, true, $4::timestamptz)
       ON CONFLICT(bucket_key) DO UPDATE SET
         last_allowed = (
           LEAST($5::float8, rate_limit_buckets.tokens + GREATEST(0.0, EXTRACT(EPOCH FROM ($4::timestamptz - rate_limit_buckets.updated_at))) * ($5::float8 / $6::float8)) >= 1.0
         ),
         tokens = CASE
           WHEN LEAST($5::float8, rate_limit_buckets.tokens + GREATEST(0.0, EXTRACT(EPOCH FROM ($4::timestamptz - rate_limit_buckets.updated_at))) * ($5::float8 / $6::float8)) >= 1.0
           THEN LEAST($5::float8, rate_limit_buckets.tokens + GREATEST(0.0, EXTRACT(EPOCH FROM ($4::timestamptz - rate_limit_buckets.updated_at))) * ($5::float8 / $6::float8)) - 1.0
           ELSE LEAST($5::float8, rate_limit_buckets.tokens + GREATEST(0.0, EXTRACT(EPOCH FROM ($4::timestamptz - rate_limit_buckets.updated_at))) * ($5::float8 / $6::float8))
         END,
         updated_at = $4::timestamptz
       RETURNING last_allowed, tokens`,
      [bucketKey, scope, subjectHash, currentTime, capacity, windowSec]
    );
    if (row && !row.last_allowed) {
      const remainingTokens = Number(row.tokens || 0);
      const retryAfter = Math.max(1, Math.ceil((1.0 - remainingTokens) * (windowSec / capacity)));
      await recordSpikeAlert(scope, subjectHash, currentTime);
      throw Object.assign(new Error('RATE_LIMITED'), { status: 429, retryAfter, scope });
    }
  }

  async function enforceChallengeLimit(ip) {
    await consumeBucket('challenge:ip:1m', ipHashFor(ip), Math.max(1, intEnv('CHALLENGE_RATE_IP_PER_MIN', 15)), 60);
  }

  async function enforceReceiptLimit(ip) {
    await consumeBucket('receipt:ip:1m', ipHashFor(ip), Math.max(1, intEnv('RECEIPT_RATE_IP_PER_MIN', 30)), 60);
  }

  async function enforceOrderIpLimit(ip) {
    const subject = ipHashFor(ip);
    await consumeBucket('order:ip:1m', subject, Math.max(1, intEnv('ORDER_RATE_IP_PER_MIN', 5)), 60);
    await consumeBucket('order:ip:15m', subject, Math.max(1, intEnv('ORDER_RATE_IP_PER_15M', 10)), 900);
  }

  async function enforceOrderPhoneLimit(normalizedPhone) {
    const subject = phoneHashFor(normalizedPhone);
    await consumeBucket('order:phone:15m', subject, Math.max(1, intEnv('ORDER_RATE_PHONE_PER_15M', 4)), 900);
    await consumeBucket('order:phone:24h', subject, Math.max(1, intEnv('ORDER_RATE_PHONE_PER_24H', 8)), 86400);
  }

  async function pruneExpiredBuckets() {
    if (!db) return;
    const cutoff = new Date(now().getTime() - 2 * 86400000);
    await db.query('DELETE FROM rate_limit_buckets WHERE updated_at < $1', [cutoff]);
  }

  async function alertMetrics() {
    if (!db) return { active_alert_buckets: 0, total_blocked_requests: 0, last_blocked_at: null };
    const cutoff = new Date(now().getTime() - 86400000);
    const [row] = await db.query(
      `SELECT count(*)::int AS active_alert_buckets,
              COALESCE(sum(blocked_count), 0)::int AS total_blocked_requests,
              max(last_triggered_at) AS last_blocked_at
       FROM security_rate_alerts
       WHERE last_triggered_at > $1`,
      [cutoff]
    );
    return row || { active_alert_buckets: 0, total_blocked_requests: 0, last_blocked_at: null };
  }

  return {
    issueChallenge,
    verifyOrderChallenge,
    enforceChallengeLimit,
    enforceReceiptLimit,
    enforceOrderIpLimit,
    enforceOrderPhoneLimit,
    pruneExpiredBuckets,
    alertMetrics
  };
}

module.exports = {
  requestOrigin,
  clientIp,
  verifySameOrigin,
  hasLeadingZeroBits,
  solvePow,
  createSecurity
};
