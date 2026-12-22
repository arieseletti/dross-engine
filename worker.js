export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    try {
      if (path === "/api/deposit" && request.method === "POST") {
        return await handleDeposit(request, env);
      }
      if (path === "/api/webhook/smartlead" && request.method === "POST") {
        return await handleSmartleadWebhook(request, env);
      }
      if (path.startsWith("/api/desk/")) {
        const authErr = checkDeskAuth(request, env);
        if (authErr) return authErr;

        if (path === "/api/desk/batches" && request.method === "GET") {
          return await handleListBatches(env);
        }
        if (path === "/api/desk/action" && request.method === "POST") {
          return await handleDeskAction(request, env);
        }
        if (path === "/api/desk/payout" && request.method === "POST") {
          return await handleLogPayout(request, env);
        }
      }

      if (env.ASSETS) {
        return await env.ASSETS.fetch(request);
      }
      return new Response("Not Found", { status: 404 });
    } catch (err) {
      return json({ error: err.message || "Internal server error" }, 500);
    }
  }
};

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Desk-Key"
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() }
  });
}

function checkDeskAuth(request, env) {
  if (!env.DESK_KEY) return null;
  const key = request.headers.get("X-Desk-Key") || "";
  if (key !== env.DESK_KEY) return json({ error: "Unauthorized" }, 401);
  return null;
}

const ROLE_PREFIXES = new Set([
  "info", "admin", "support", "sales", "contact", "hello", "noreply",
  "no-reply", "billing", "office", "help", "team", "marketing", "hr", "jobs"
]);

function isValidEmail(e) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
}

// ============================================================================
// 1. PUBLIC DEPOSIT INTAKE (R2 VAULT + D1 GLOBAL SUPPRESSION CHECK)
// ============================================================================
async function handleDeposit(request, env) {
  const body = await request.json();
  const {
    depositor_name, depositor_email, company_name, offer_url,
    avg_deal_value, list_source, tracking_rail, stage1_depositor_pct,
    terms_accepted, contacts, raw_csv_text
  } = body;

  if (!terms_accepted) return json({ error: "Clickwrap terms must be accepted." }, 400);
  if (!depositor_name || !depositor_email || !company_name || !offer_url) {
    return json({ error: "Missing required depositor or offer fields." }, 400);
  }
  if (!Array.isArray(contacts) || contacts.length === 0) {
    return json({ error: "No contacts found in CSV." }, 400);
  }

  const batchId = "DRS-" + crypto.randomUUID().slice(0, 8).toUpperCase();
  const now = new Date().toISOString();
  const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const r2Key = `deposits/${batchId}/raw.csv`;

  if (env.VAULT && raw_csv_text) {
    await env.VAULT.put(r2Key, raw_csv_text, {
      httpMetadata: { contentType: "text/csv" },
      customMetadata: { batch_id: batchId, company: company_name }
    });
  }

  const seen = new Set();
  const cleanList = [];
  let dedupStripped = 0;
  let invalidCount = 0;

  for (const row of contacts) {
    const email = String(row.email || "").trim().toLowerCase();
    if (!email || !isValidEmail(email)) {
      invalidCount++;
      continue;
    }
    const prefix = email.split("@")[0];
    if (ROLE_PREFIXES.has(prefix)) {
      invalidCount++;
      continue;
    }
    if (seen.has(email)) {
      dedupStripped++;
      continue;
    }
    seen.add(email);
    cleanList.push({
      email,
      first_name: String(row.first_name || "").trim().slice(0, 80),
      last_name: String(row.last_name || "").trim().slice(0, 80),
      street_address: String(row.street_address || "").trim().slice(0, 140),
      city: String(row.city || "").trim().slice(0, 80),
      region: String(row.region || "").trim().slice(0, 60),
      postal_code: String(row.postal_code || "").trim().slice(0, 24)
    });
  }

  const suppressedSet = new Set();
  for (let i = 0; i < cleanList.length; i += 80) {
    const chunk = cleanList.slice(i, i + 80);
    const placeholders = chunk.map(() => "?").join(",");
    const res = await env.DB.prepare(
      `SELECT email FROM dross_suppression WHERE email IN (${placeholders})`
    ).bind(...chunk.map(c => c.email)).all();
    for (const r of (res.results || [])) suppressedSet.add(r.email);
  }

  const dealCents = Math.max(0, Math.round(Number(avg_deal_value || 0) * 100));
  const splitPct = [65, 70].includes(Number(stage1_depositor_pct)) ? Number(stage1_depositor_pct) : 65;
  const rail = ["stripe_hosted", "affiliate_code", "tracked_inbox"].includes(tracking_rail)
    ? tracking_rail : "stripe_hosted";

  await env.DB.prepare(`
    INSERT INTO dross_batches (
      batch_id, depositor_name, depositor_email, company_name, offer_url,
      avg_deal_value_cents, list_source, tracking_rail, stage1_depositor_pct,
      stage2_depositor_pct, status, total_uploaded, dedup_stripped, dead_count,
      r2_csv_key, terms_accepted_at, terms_ip
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 50, 'pending_review', ?, ?, ?, ?, ?, ?)
  `).bind(
    batchId, depositor_name, depositor_email, company_name, offer_url,
    dealCents, list_source || "Stale CRM", rail, splitPct,
    contacts.length, dedupStripped + suppressedSet.size, invalidCount,
    r2Key, now, clientIp
  ).run();

  const insertLimit = Math.min(cleanList.length, 5000);
  const stmts = [];
  for (let i = 0; i < insertLimit; i++) {
    const c = cleanList[i];
    const isSup = suppressedSet.has(c.email);
    stmts.push(
      env.DB.prepare(`
        INSERT OR IGNORE INTO dross_contacts (
          contact_id, batch_id, email, first_name, last_name,
          street_address, city, region, postal_code, hygiene_status, slice, stage
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        crypto.randomUUID(), batchId, c.email, c.first_name, c.last_name,
        c.street_address, c.city, c.region, c.postal_code,
        isSup ? "suppressed" : "pending",
        isSup ? "quarantined" : "unassigned",
        isSup ? "unsubscribed" : "queued"
      )
    );
  }
  for (let i = 0; i < stmts.length; i += 100) {
    await env.DB.batch(stmts.slice(i, i + 100));
  }

  await logEvent(env, batchId, "deposit_received",
    `Deposited ${contacts.length} rows (${cleanList.length - suppressedSet.size} queued for bulk verification, ${dedupStripped + suppressedSet.size} dedup/suppressed, ${invalidCount} syntax/role stripped).`
  );

  return json({
    ok: true,
    batch_id: batchId,
    total_uploaded: contacts.length,
    queued_for_verification: cleanList.length - suppressedSet.size,
    dedup_and_suppressed: dedupStripped + suppressedSet.size,
    syntax_and_role_stripped: invalidCount
  });
}

// ============================================================================
// 2. OPERATOR DESK: LIST BATCHES & ACTIONS
// ============================================================================
async function handleListBatches(env) {
  const batches = await env.DB.prepare(
    `SELECT * FROM dross_batches ORDER BY created_at DESC LIMIT 50`
  ).all();
  const payouts = await env.DB.prepare(
    `SELECT * FROM dross_payouts ORDER BY created_at DESC LIMIT 100`
  ).all();
  const events = await env.DB.prepare(
    `SELECT * FROM dross_events ORDER BY created_at DESC LIMIT 50`
  ).all();
  return json({
    batches: batches.results || [],
    payouts: payouts.results || [],
    events: events.results || []
  });
}

async function handleDeskAction(request, env) {
  const { batch_id, action, smartlead_campaign_id } = await request.json();
  if (!batch_id || !action) return json({ error: "Missing batch_id or action" }, 400);

  const batch = await env.DB.prepare(
    `SELECT * FROM dross_batches WHERE batch_id = ?`
  ).bind(batch_id).first();
  if (!batch) return json({ error: "Batch not found" }, 404);

  const now = new Date().toISOString();

  // ACTION 1: Approve Bulk Verification (MillionVerifier Bulk API v2 or local mark)
  if (action === "approve_verify") {
    const pending = await env.DB.prepare(
      `SELECT email FROM dross_contacts WHERE batch_id = ? AND hygiene_status = 'pending'`
    ).bind(batch_id).all();
    const emails = (pending.results || []).map(r => r.email);

    if (env.MILLIONVERIFIER_API_KEY && emails.length > 0) {
      const form = new FormData();
      form.append("file_contents", new Blob([emails.join("\n")], { type: "text/csv" }), `${batch_id}.csv`);
      const mvRes = await fetch(
        `https://bulkapi.millionverifier.com/bulkapi/v2/upload?key=${encodeURIComponent(env.MILLIONVERIFIER_API_KEY)}`,
        { method: "POST", body: form }
      );
      const mvJson = await mvRes.json();
      await env.DB.prepare(
        `UPDATE dross_batches SET status = 'verifying_bulk', mv_file_id = ? WHERE batch_id = ?`
      ).bind(String(mvJson.file_id || ""), batch_id).run();
      await logEvent(env, batch_id, "mv_bulk_uploaded", `Uploaded ${emails.length} emails to MillionVerifier (file_id: ${mvJson.file_id}).`);
      return json({ ok: true, status: "verifying_bulk", mv_file_id: mvJson.file_id });
    }

    await env.DB.prepare(
      `UPDATE dross_contacts SET hygiene_status = 'ok' WHERE batch_id = ? AND hygiene_status = 'pending'`
    ).bind(batch_id).run();
    await env.DB.prepare(
      `UPDATE dross_batches SET status = 'verifying_bulk', valid_count = ? WHERE batch_id = ?`
    ).bind(emails.length, batch_id).run();
    await logEvent(env, batch_id, "verify_marked_ok", `Marked ${emails.length} contacts as verified (no MV key configured).`);
    return json({ ok: true, status: "verifying_bulk", valid_count: emails.length });
  }

  // ACTION 1B: Pull Finished MillionVerifier Results Into D1
  if (action === "sync_mv") {
    if (!env.MILLIONVERIFIER_API_KEY) return json({ error: "MILLIONVERIFIER_API_KEY not set." }, 400);
    if (!batch.mv_file_id) return json({ error: "No MillionVerifier file_id on this batch yet. Run Step 1 first." }, 400);

    const infoRes = await fetch(
      `https://bulkapi.millionverifier.com/bulkapi/v2/fileinfo?key=${encodeURIComponent(env.MILLIONVERIFIER_API_KEY)}&file_id=${encodeURIComponent(batch.mv_file_id)}`
    );
    const info = await infoRes.json();
    if (info.status !== "finished") {
      return json({
        ok: true,
        pending: true,
        message: `MillionVerifier status: ${info.status || "processing"} (${info.percent || 0}%). Try again in a moment.`
      });
    }

    const dlRes = await fetch(
      `https://bulkapi.millionverifier.com/bulkapi/v2/download?key=${encodeURIComponent(env.MILLIONVERIFIER_API_KEY)}&file_id=${encodeURIComponent(batch.mv_file_id)}&filter=all`
    );
    const csvText = await dlRes.text();
    const lines = csvText.split(/\r?\n/).filter(l => l.trim().length > 0);
    if (lines.length < 2) return json({ error: "Empty report returned from MillionVerifier." }, 500);

    const cleanCell = (s) => String(s || "").replace(/^"|"$/g, "").trim();
    const headers = lines[0].split(",").map(h => cleanCell(h).toLowerCase());
    const idxEmail = headers.findIndex(h => h.includes("email"));
    const idxResult = headers.findIndex(h => h === "result");
    if (idxEmail === -1 || idxResult === -1) {
      return json({ error: "Unexpected MillionVerifier CSV header format." }, 500);
    }

    const stmts = [];
    let okCount = 0, catchallCount = 0, invalidCount = 0;

    for (let i = 1; i < lines.length; i++) {
      const cols = lines[i].split(",").map(cleanCell);
      const email = (cols[idxEmail] || "").toLowerCase();
      const result = (cols[idxResult] || "").toLowerCase();
      if (!email) continue;

      let status = "invalid";
      let slice = "quarantined";
      if (result === "ok") {
        status = "ok";
        slice = "unassigned";
        okCount++;
      } else if (result === "catch_all") {
        status = "catch_all";
        catchallCount++;
      } else {
        invalidCount++;
      }

      stmts.push(
        env.DB.prepare(
          `UPDATE dross_contacts SET hygiene_status = ?, slice = ? WHERE batch_id = ? AND email = ?`
        ).bind(status, slice, batch_id, email)
      );
    }

    for (let i = 0; i < stmts.length; i += 100) {
      await env.DB.batch(stmts.slice(i, i + 100));
    }

    const totalDead = Math.max(0, (batch.total_uploaded || 0) - (batch.dedup_stripped || 0) - okCount - catchallCount);
    await env.DB.prepare(
      `UPDATE dross_batches SET valid_count = ?, catchall_count = ?, dead_count = ? WHERE batch_id = ?`
    ).bind(okCount, catchallCount, totalDead, batch_id).run();

    await logEvent(env, batch_id, "mv_results_synced",
      `Synced MillionVerifier report: ${okCount} valid, ${catchallCount} catch-all quarantined, ${invalidCount} invalid stripped.`
    );

    return json({ ok: true, valid_count: okCount, catchall_count: catchallCount, invalid_count: invalidCount });
  }

  // ACTION 2: Assign 10% Safety Slice & Launch Stage 1 Test
  if (action === "launch_test_10") {
    const valid = await env.DB.prepare(
      `SELECT contact_id, email, first_name, last_name FROM dross_contacts
       WHERE batch_id = ? AND hygiene_status = 'ok' AND slice = 'unassigned'`
    ).bind(batch_id).all();
    const rows = valid.results || [];
    if (rows.length === 0) return json({ error: "No unassigned verified contacts available." }, 400);

    for (let i = rows.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
    const testSize = Math.max(1, Math.ceil(rows.length * 0.1));
    const testSlice = rows.slice(0, testSize);
    const mainSlice = rows.slice(testSize);

    const stmts = [
      ...testSlice.map(c => env.DB.prepare(
        `UPDATE dross_contacts SET slice = 'test_10', stage = 'stage1_active' WHERE contact_id = ?`
      ).bind(c.contact_id)),
      ...mainSlice.map(c => env.DB.prepare(
        `UPDATE dross_contacts SET slice = 'main_90' WHERE contact_id = ?`
      ).bind(c.contact_id))
    ];
    for (let i = 0; i < stmts.length; i += 100) {
      await env.DB.batch(stmts.slice(i, i + 100));
    }

    const campId = smartlead_campaign_id || batch.smartlead_stage1_campaign_id || "";
    if (env.SMARTLEAD_API_KEY && campId) {
      await pushToSmartlead(env.SMARTLEAD_API_KEY, campId, testSlice);
    }

    await env.DB.prepare(
      `UPDATE dross_batches SET status = 'stage1_test_10', valid_count = ?, smartlead_stage1_campaign_id = ?, stage1_started_at = ? WHERE batch_id = ?`
    ).bind(rows.length, campId, now, batch_id).run();

    await logEvent(env, batch_id, "stage1_test_10_launched",
      `Assigned ${testSlice.length} contacts to 10% safety slice; ${mainSlice.length} held in 90% main vault.`
    );
    return json({ ok: true, status: "stage1_test_10", test_count: testSlice.length, main_count: mainSlice.length });
  }

  // ACTION 3: Unlock Remaining 90% Main Slice
  if (action === "unlock_main_90") {
    const main = await env.DB.prepare(
      `SELECT contact_id, email, first_name, last_name FROM dross_contacts
       WHERE batch_id = ? AND slice = 'main_90' AND stage = 'queued'`
    ).bind(batch_id).all();
    const rows = main.results || [];
    const campId = smartlead_campaign_id || batch.smartlead_stage1_campaign_id || "";

    if (env.SMARTLEAD_API_KEY && campId && rows.length > 0) {
      await pushToSmartlead(env.SMARTLEAD_API_KEY, campId, rows);
    }

    await env.DB.prepare(
      `UPDATE dross_contacts SET stage = 'stage1_active' WHERE batch_id = ? AND slice = 'main_90' AND stage = 'queued'`
    ).bind(batch_id).run();
    await env.DB.prepare(
      `UPDATE dross_batches SET status = 'stage1_main_90' WHERE batch_id = ?`
    ).bind(batch_id).run();

    await logEvent(env, batch_id, "stage1_main_90_unlocked", `10% safety gate cleared. Released ${rows.length} contacts to Stage 1.`);
    return json({ ok: true, status: "stage1_main_90", released: rows.length });
  }

  // ACTION 4: Graduate Strictly Unresponsive Contacts to Stage 2 Salvage (Day 21+)
  if (action === "start_stage2") {
    const unresp = await env.DB.prepare(
      `SELECT contact_id, email, first_name, last_name FROM dross_contacts
       WHERE batch_id = ? AND stage = 'stage1_active'`
    ).bind(batch_id).all();
    const rows = unresp.results || [];
    const campId = smartlead_campaign_id || batch.smartlead_stage2_campaign_id || "";

    if (env.SMARTLEAD_API_KEY && campId && rows.length > 0) {
      await pushToSmartlead(env.SMARTLEAD_API_KEY, campId, rows);
    }

    await env.DB.prepare(
      `UPDATE dross_contacts SET stage = 'stage2_active' WHERE batch_id = ? AND stage = 'stage1_active'`
    ).bind(batch_id).run();
    await env.DB.prepare(
      `UPDATE dross_batches SET status = 'stage2_salvage', smartlead_stage2_campaign_id = ?, stage2_started_at = ? WHERE batch_id = ?`
    ).bind(campId, now, batch_id).run();

    await logEvent(env, batch_id, "stage2_salvage_started",
      `Graduated ${rows.length} zero-reply/zero-purchase contacts to Stage 2 Salvage wave.`
    );
    return json({ ok: true, status: "stage2_salvage", graduated: rows.length });
  }

  // ACTION 5: Halt & Globally Quarantine Bad List
  if (action === "halt_quarantine") {
    await haltAndQuarantine(env, batch_id, "Manual operator halt / compromised list quarantine.");
    return json({ ok: true, status: "halted_bad_list" });
  }

  // ACTION 6: Day 46 Clean Close
  if (action === "close_day46") {
    await env.DB.prepare(
      `UPDATE dross_batches SET status = 'closed_day46', closed_at = ? WHERE batch_id = ?`
    ).bind(now, batch_id).run();
    await logEvent(env, batch_id, "closed_day46", "Batch closed cleanly on Day 46. Ledger finalized.");
    return json({ ok: true, status: "closed_day46" });
  }

  return json({ error: "Unknown action" }, 400);
}

// ============================================================================
// 3. PAYOUT LEDGER (CHECK #1 DAY 21 & CHECK #2 DAY 45)
// ============================================================================
async function handleLogPayout(request, env) {
  const { batch_id, check_type, gross_dollars, status } = await request.json();
  const batch = await env.DB.prepare(
    `SELECT * FROM dross_batches WHERE batch_id = ?`
  ).bind(batch_id).first();
  if (!batch) return json({ error: "Batch not found" }, 404);

  const grossCents = Math.round(Number(gross_dollars || 0) * 100);
  const pct = check_type === "day21_revival" ? batch.stage1_depositor_pct : batch.stage2_depositor_pct;
  const depositorShare = check_type === "cost_recovery_offset" ? 0 : Math.round(grossCents * (pct / 100));
  const drossShare = grossCents - depositorShare;

  await env.DB.prepare(`
    INSERT INTO dross_payouts (
      payout_id, batch_id, check_type, gross_cents, depositor_share_cents, dross_share_cents, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(
    "PAY-" + crypto.randomUUID().slice(0, 8).toUpperCase(),
    batch_id, check_type, grossCents, depositorShare, drossShare, status || "ready"
  ).run();

  await logEvent(env, batch_id, "payout_logged",
    `Logged ${check_type}: $${(grossCents / 100).toFixed(2)} gross ($${(depositorShare / 100).toFixed(2)} depositor / $${(drossShare / 100).toFixed(2)} DROSS).`
  );
  return json({ ok: true });
}

// ============================================================================
// 4. SMARTLEAD WEBHOOK (AUTO-HALT ON BOUNCE > 5% OR COMPLAINT > 0.3%)
// ============================================================================
async function handleSmartleadWebhook(request, env) {
  const payload = await request.json();
  const eventType = String(payload.event_type || payload.type || "").toLowerCase();
  const email = String(payload.to_email || payload.email || "").trim().toLowerCase();
  if (!email) return json({ ok: true });

  const contact = await env.DB.prepare(
    `SELECT contact_id, batch_id, slice FROM dross_contacts WHERE email = ? ORDER BY created_at DESC LIMIT 1`
  ).bind(email).first();
  if (!contact) return json({ ok: true });

  if (eventType.includes("bounce")) {
    await env.DB.prepare(`UPDATE dross_contacts SET stage = 'bounced' WHERE contact_id = ?`).bind(contact.contact_id).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO dross_suppression (email, reason, source_batch_id) VALUES (?, 'hard_bounce', ?)`)
      .bind(email, contact.batch_id).run();
  } else if (eventType.includes("complaint") || eventType.includes("spam")) {
    await env.DB.prepare(`UPDATE dross_contacts SET stage = 'complained' WHERE contact_id = ?`).bind(contact.contact_id).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO dross_suppression (email, reason, source_batch_id) VALUES (?, 'spam_complaint', ?)`)
      .bind(email, contact.batch_id).run();
  } else if (eventType.includes("unsubscribe")) {
    await env.DB.prepare(`UPDATE dross_contacts SET stage = 'unsubscribed' WHERE contact_id = ?`).bind(contact.contact_id).run();
    await env.DB.prepare(`INSERT OR IGNORE INTO dross_suppression (email, reason, source_batch_id) VALUES (?, 'unsubscribed', ?)`)
      .bind(email, contact.batch_id).run();
  } else if (eventType.includes("reply")) {
    await env.DB.prepare(`UPDATE dross_contacts SET stage = 'stage1_replied' WHERE contact_id = ? AND stage = 'stage1_active'`)
      .bind(contact.contact_id).run();
  }

  if (contact.slice === "test_10") {
    const stats = await env.DB.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN stage = 'bounced' THEN 1 ELSE 0 END) AS bounces,
        SUM(CASE WHEN stage = 'complained' THEN 1 ELSE 0 END) AS complaints
      FROM dross_contacts WHERE batch_id = ? AND slice = 'test_10'
    `).bind(contact.batch_id).first();

    const total = stats?.total || 1;
    const bounceRate = (stats?.bounces || 0) / total;
    const compRate = (stats?.complaints || 0) / total;

    await env.DB.prepare(
      `UPDATE dross_batches SET test_bounce_rate = ?, test_complaint_rate = ? WHERE batch_id = ?`
    ).bind(bounceRate, compRate, contact.batch_id).run();

    if (bounceRate > 0.05 || compRate > 0.003) {
      await haltAndQuarantine(env, contact.batch_id,
        `Auto-halted: 10% slice breached safety floor (bounce ${(bounceRate * 100).toFixed(2)}%, complaint ${(compRate * 100).toFixed(2)}%).`
      );
    }
  }

  return json({ ok: true });
}

async function haltAndQuarantine(env, batchId, reason) {
  await env.DB.prepare(
    `UPDATE dross_batches SET status = 'halted_bad_list', is_blacklisted = 1 WHERE batch_id = ?`
  ).bind(batchId).run();
  await env.DB.prepare(`
    INSERT OR IGNORE INTO dross_suppression (email, reason, source_batch_id)
    SELECT email, 'bad_faith_quarantine', batch_id FROM dross_contacts WHERE batch_id = ?
  `).bind(batchId).run();
  await logEvent(env, batchId, "halted_bad_list", reason);
}

async function pushToSmartlead(apiKey, campaignId, contacts) {
  for (let i = 0; i < contacts.length; i += 100) {
    const chunk = contacts.slice(i, i + 100).map(c => ({
      email: c.email,
      first_name: c.first_name || "",
      last_name: c.last_name || ""
    }));
    await fetch(
      `https://server.smartlead.ai/api/v1/campaigns/${encodeURIComponent(campaignId)}/leads?api_key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lead_list: chunk })
      }
    );
  }
}

async function logEvent(env, batchId, eventType, summary) {
  await env.DB.prepare(
    `INSERT INTO dross_events (event_id, batch_id, event_type, summary) VALUES (?, ?, ?, ?)`
  ).bind(crypto.randomUUID(), batchId, eventType, summary).run();
}
