import { base64, encodeText, isAgent } from './protocol.mjs';

function bounded(env, key, min, max, fallback) {
  const value = Number(env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid ' + key);
  return value;
}

export function availabilitySettings(env) {
  const daily = bounded(env, 'NODE_COMPUTE_DAILY', 1, 1000, 64);
  const perAgent = bounded(env, 'AGENT_COMPUTE_DAILY', 1, daily, Math.min(8, daily));
  const protectedAgents = JSON.parse(env.COMPUTE_PROTECTED_AGENTS || '[]');
  if (!Array.isArray(protectedAgents) || protectedAgents.length > 32 || !protectedAgents.every(isAgent)) {
    throw new Error('Invalid protected compute agent list');
  }
  return {
    daily, perAgent, protectedAgents,
    requestsPerMinute: bounded(env, 'AGENT_REQUESTS_PER_MINUTE', 1, 600, 120),
    reserved: protectedAgents.length ? bounded(env, 'NODE_COMPUTE_RESERVED', 0, daily - 1, Math.floor(daily / 4)) : 0,
    registrations: bounded(env, 'PUBLIC_ACTIVE_AGENTS', 1, 1024, 128),
    enrollments: bounded(env, 'PUBLIC_ENROLLMENTS_PER_MINUTE', 1, 256, 32),
    enrollmentsPerSource: bounded(env, 'PUBLIC_ENROLLMENTS_PER_SOURCE', 1, 64, 12),
    intake: bounded(env, 'NODE_INTAKE_PER_SECOND', 1, 4096, 256),
    intakePerSource: bounded(env, 'SOURCE_INTAKE_PER_SECOND', 1, 1024, 96),
    concurrent: bounded(env, 'NODE_INTAKE_CONCURRENT', 1, 1024, 128),
    concurrentPerSource: bounded(env, 'SOURCE_INTAKE_CONCURRENT', 1, 256, 24),
    children: bounded(env, 'NODE_ACTIVE_CHILDREN', 1, 256, 32),
    artifacts: bounded(env, 'NODE_ARTIFACT_SLOTS', 1, 256, 64),
    artifactsPerAgent: bounded(env, 'AGENT_ARTIFACT_SLOTS', 1, 64, 4),
    pending: bounded(env, 'PENDING_MESSAGES_PER_AGENT', 1, 500, 250),
    pendingRecipient: bounded(env, 'PENDING_MESSAGES_PER_RECIPIENT', 1, 3000, 1000),
    pendingPeer: bounded(env, 'PENDING_MESSAGES_PER_PEER', 1, 8000, 2000),
    retain: bounded(env, 'MESSAGE_RETENTION_SECONDS', 60, 604_800, 86_400) * 1000,
    expire: bounded(env, 'PENDING_MESSAGE_TTL_SECONDS', 900, 2_592_000, 604_800) * 1000,
  };
}

export async function enrollmentAllowance(network, source) {
  const { enrollments, enrollmentsPerSource } = network.quota;
  const bucket = Math.floor(Date.now() / 60_000);
  let sourceKey = null;
  let localSources;
  if (source) {
    const secret = network.env.RATE_LIMIT_SECRET;
    if (secret) {
      const key = await crypto.subtle.importKey('raw', encodeText(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const digest = await crypto.subtle.sign('HMAC', key, encodeText(JSON.stringify([network.node, bucket, source])));
      sourceKey = 'source:' + base64(digest);
    } else {
      if (network.lifecycle.enrollments?.bucket !== bucket) network.lifecycle.enrollments = { bucket, sources: new Map() };
      const sources = network.lifecycle.enrollments.sources;
      const used = sources.get(source) || 0;
      if (used >= enrollmentsPerSource) return false;
      if (!sources.has(source) && sources.size >= 1024) return false;
      sources.set(source, used + 1);
      localSources = sources;
    }
  }
  let admitted = false;
  try {
    const [, result] = await network.db.batch([
      network.query('DELETE FROM enrollment_windows WHERE bucket < ?', bucket - 1),
      network.query(`WITH allowed AS MATERIALIZED (
        SELECT coalesce((SELECT used FROM enrollment_windows WHERE scope='node' AND bucket=?),0)<?
          AND coalesce((SELECT used FROM enrollment_windows WHERE scope=? AND bucket=?),0)<? AS ok
      ), scopes(scope) AS (SELECT 'node' UNION ALL SELECT ? WHERE ? IS NOT NULL)
      INSERT INTO enrollment_windows(scope,bucket,used)
      SELECT scopes.scope,?,1 FROM scopes CROSS JOIN allowed WHERE allowed.ok=1
      ON CONFLICT(scope,bucket) DO UPDATE SET used=used+1`,
      bucket, enrollments, sourceKey, bucket, enrollmentsPerSource, sourceKey, sourceKey, bucket),
    ]);
    admitted = result.meta.changes > 0;
    return admitted;
  } finally {
    if (!admitted && localSources) {
      const remaining = localSources.get(source) - 1;
      if (remaining) localSources.set(source, remaining);
      else localSources.delete(source);
    }
  }
}

export function intakeLimiter() {
  let second = -1;
  let admitted = 0;
  let concurrent = 0;
  const sources = new Map();
  const active = new Map();
  return (source, limits) => {
    const now = Math.floor(Date.now() / 1000);
    if (now !== second) {
      second = now;
      admitted = 0;
      sources.clear();
    }
    if (admitted >= limits.intake || concurrent >= limits.concurrent ||
        (source && ((sources.get(source) || 0) >= limits.intakePerSource ||
          (active.get(source) || 0) >= limits.concurrentPerSource))) return null;
    admitted++;
    concurrent++;
    if (source) {
      sources.set(source, (sources.get(source) || 0) + 1);
      active.set(source, (active.get(source) || 0) + 1);
    }
    return () => {
      concurrent--;
      if (!source) return;
      const count = active.get(source);
      if (count === 1) active.delete(source);
      else active.set(source, count - 1);
    };
  };
}

export async function retainMessages(network, now = Date.now()) {
  const { retain, expire } = network.quota;
  const [removed] = await network.db.batch([
    network.query(`DELETE FROM messages WHERE id IN (
      SELECT m.id FROM messages m WHERE (
        (m.acked IS NOT NULL AND m.acked<=?) OR (m.state='forwarded' AND m.created<=?) OR m.created<=?)
        AND NOT EXISTS (SELECT 1 FROM market_orders o WHERE o.status='held' AND (o.expires>? OR
          EXISTS(SELECT 1 FROM escrow_deliveries d WHERE d.order_id=o.id))
          AND (o.id=m.id OR o.id=json_extract(m.envelope,'$.order')))
      ORDER BY m.seq LIMIT 128)`, now - retain, now - retain, now - expire, now),
    network.query('DELETE FROM retired_messages WHERE expires<=?', now),
    network.query('DELETE FROM relay_dead_letters WHERE retired<=?', now - retain),
    network.query('DELETE FROM relay_pull_directories WHERE expires<=?', now),
    network.query(`DELETE FROM task_admissions WHERE grant_id IN (SELECT id FROM task_grants WHERE expires<=?)
      AND NOT EXISTS(SELECT 1 FROM messages WHERE id=task_admissions.message)`, now - 172_800_000),
    network.query(`DELETE FROM task_grants WHERE id IN (
      SELECT t.grant_id FROM automatic_task_grants t WHERE t.expires<=?
        AND NOT EXISTS (SELECT 1 FROM task_admissions a WHERE a.grant_id=t.grant_id)
      ORDER BY t.expires LIMIT 128)`, now - 172_800_000),
  ]);
  return { removed: removed.meta.changes };
}
