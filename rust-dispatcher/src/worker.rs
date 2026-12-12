use crate::config::AppConfig;
use crate::rules::{redact_phone, RulesEngine};
use crate::wati::{humanize_failure_reason, FallbackMessageContent, SendOutcome, WatiClient};
use bson::{doc, DateTime as BsonDateTime, Document};
use futures::stream::TryStreamExt;
use mongodb::options::{FindOptions, ReturnDocument};
use mongodb::Database;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Notify, Semaphore};

#[derive(Clone)]
pub struct WorkerContext {
    pub db: Database,
    pub rules: RulesEngine,
    pub wati: WatiClient,
    pub config: AppConfig,
    pub notify: Arc<Notify>,
    pub semaphore: Arc<Semaphore>,
}

pub async fn run_scheduler_loop(ctx: WorkerContext) {
    let poll_ms = ctx.rules.rules.retry_and_concurrency.scheduler_poll_interval_ms;
    tracing::info!(
        poll_interval_ms = poll_ms,
        max_concurrent = ctx.rules.rules.retry_and_concurrency.max_concurrent_sends,
        demo_mode = ctx.config.is_demo_mode(),
        "Starting Rust WATI scheduler & bounded dispatcher loop"
    );

    loop {
        if let Err(err) = tick_once(&ctx).await {
            tracing::error!(error = %err, "Scheduler tick encountered error");
        }

        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(poll_ms)) => {}
            _ = ctx.notify.notified() => {
                tracing::debug!("Scheduler woken via explicit notification");
            }
        }
    }
}

async fn tick_once(ctx: &WorkerContext) -> Result<(), mongodb::error::Error> {
    let now = BsonDateTime::now();
    let runs_coll = ctx.db.collection::<Document>("campaignruns");

    // 1. Evaluate Scheduled and Queued runs against single-source-of-truth dispatch rules
    let claimable_statuses: Vec<&str> = ctx
        .rules
        .rules
        .dispatch_rules
        .claimable_run_statuses
        .iter()
        .map(|s| s.as_str())
        .collect();

    let mut cursor = runs_coll
        .find(doc! { "status": { "$in": claimable_statuses } })
        .await?;

    let mut verified_this_tick = std::collections::HashSet::new();
    while let Some(run) = cursor.try_next().await? {
        let run_id = match run.get_str("runId") {
            Ok(id) => id.to_string(),
            Err(_) => continue,
        };
        let status = run.get_str("status").unwrap_or("Queued");
        let template_name = run.get_str("providerTemplateName").unwrap_or("");
        let requested_send_at = match run.get_datetime("requestedSendAt") {
            Ok(dt) => *dt,
            Err(_) => now,
        };

        let tmpl_check = ctx.wati.check_template_status(&ctx.db, template_name).await;

        if ctx.rules.is_template_rejected(&tmpl_check.status) {
            let reason = tmpl_check
                .rejection_reason
                .unwrap_or_else(|| format!("Provider template status: {}", tmpl_check.status));
            let _ = runs_coll
                .update_one(
                    doc! { "runId": &run_id, "status": { "$in": ["Scheduled", "Queued"] } },
                    doc! {
                        "$set": {
                            "status": "Needs attention",
                            "providerTemplateStatus": &tmpl_check.status,
                            "actionableError": "This message needs revision before it can be sent.",
                            "providerDiagnostics": &reason,
                            "updatedAt": now,
                        }
                    },
                )
                .await;
            tracing::warn!(run_id = %run_id, template = %template_name, "Run halted: template rejected/unusable");
            continue;
        }

        let time_arrived = requested_send_at.timestamp_millis() <= now.timestamp_millis();
        let template_usable = ctx.rules.is_template_usable(&tmpl_check.status);

        if !template_usable {
            // Keep held cleanly until template approval arrives; if scheduled time already passed, transition Scheduled -> Queued
            let next_status = if time_arrived { "Queued" } else { status };
            let _ = runs_coll
                .update_one(
                    doc! { "runId": &run_id },
                    doc! {
                        "$set": {
                            "status": next_status,
                            "providerTemplateStatus": &tmpl_check.status,
                            "holdReason": "awaiting_template_approval",
                            "updatedAt": now,
                        }
                    },
                )
                .await;
            continue;
        }

        // Template is usable; only dispatch when requestedSendAt has arrived
        if !time_arrived {
            let _ = runs_coll
                .update_one(
                    doc! { "runId": &run_id },
                    doc! {
                        "$set": {
                            "providerTemplateStatus": &tmpl_check.status,
                            "holdReason": bson::Bson::Null,
                            "updatedAt": now,
                        }
                    },
                )
                .await;
            continue;
        }

        // Atomically claim the run to transition to Sending and record actualStartedAt
        let claimed = runs_coll
            .find_one_and_update(
                doc! {
                    "runId": &run_id,
                    "status": { "$in": ["Scheduled", "Queued"] },
                },
                doc! {
                    "$set": {
                        "status": "Sending",
                        "actualStartedAt": now,
                        "providerTemplateStatus": &tmpl_check.status,
                        "holdReason": bson::Bson::Null,
                        "updatedAt": now,
                    }
                },
            )
            .return_document(ReturnDocument::After)
            .await?;

        if claimed.is_some() {
            tracing::info!(run_id = %run_id, "Claimed campaign run for dispatch");
            verified_this_tick.insert(run_id);
        }
    }

    // 2. Dispatch pending recipients for runs in Sending status with bounded concurrency
    let mut sending_cursor = runs_coll.find(doc! { "status": "Sending" }).await?;
    while let Some(run) = sending_cursor.try_next().await? {
        let run_id = run.get_str("runId").unwrap_or("");
        if !verified_this_tick.contains(run_id) {
            let template_name = run.get_str("providerTemplateName").unwrap_or("");
            let check = ctx.wati.check_template_status(&ctx.db, template_name).await;
            if !ctx.rules.is_template_usable(&check.status) {
                if ctx.rules.is_template_rejected(&check.status) {
                    runs_coll
                        .update_one(
                            doc! { "runId": run_id, "status": "Sending" },
                            doc! { "$set": {
                                "status": "Needs attention",
                                "providerTemplateStatus": &check.status,
                                "actionableError": "This message needs revision before it can be sent.",
                                "providerDiagnostics": check.rejection_reason,
                                "updatedAt": BsonDateTime::now(),
                            }},
                        )
                        .await?;
                }
                continue;
            }
        }
        dispatch_run_batch(ctx, run).await?;
    }

    // 3. Reconcile recent live delivery milestones (DELIVERED / READ / async FAILED) even without inbound webhooks
    if !ctx.config.is_demo_mode() {
        sync_live_delivery_statuses(ctx).await?;
        // 4. Pick up replies from WATI conversations (works even when no webhook reaches this server)
        sync_inbound_replies(ctx).await?;
    }

    Ok(())
}

/// Checks the WATI conversation of a few recently messaged recipients per tick for replies.
/// Each recipient is checked at most once a minute, for 72 hours after their message was sent.
async fn sync_inbound_replies(ctx: &WorkerContext) -> Result<(), mongodb::error::Error> {
    let now = BsonDateTime::now();
    let stale_before = BsonDateTime::from_millis(now.timestamp_millis() - 60_000);
    let window_start = BsonDateTime::from_millis(now.timestamp_millis() - 72 * 60 * 60 * 1000);
    let rec_coll = ctx.db.collection::<Document>("runrecipients");
    let opts = FindOptions::builder().sort(doc! { "lastReplyPollAt": 1 }).limit(3).build();
    let due: Vec<Document> = rec_coll
        .find(doc! {
            "status": { "$in": ["sent", "delivered", "read"] },
            "sentAt": { "$gte": window_start },
            "$or": [
                { "lastReplyPollAt": { "$exists": false } },
                { "lastReplyPollAt": bson::Bson::Null },
                { "lastReplyPollAt": { "$lte": stale_before } }
            ]
        })
        .with_options(opts)
        .await?
        .try_collect()
        .await?;

    for rec in due {
        let Ok(rec_id) = rec.get_str("recipientRecordId") else { continue };
        let Ok(phone) = rec.get_str("normalizedPhone") else { continue };
        let sent_ms = rec.get_datetime("sentAt").map(|d| d.timestamp_millis()).unwrap_or(0);
        let _ = rec_coll
            .update_one(doc! { "recipientRecordId": rec_id }, doc! { "$set": { "lastReplyPollAt": now } })
            .await;
        let Some(messages) = ctx.wati.fetch_inbound_messages(phone).await else { continue };
        for msg in messages.iter().filter(|m| m.created.timestamp_millis() > sent_ms) {
            crate::replies::store_inbound_reply(
                &ctx.db,
                crate::replies::InboundReply {
                    provider_message_id: &msg.id,
                    phone,
                    text: &msg.text,
                    reply_context_id: msg.reply_context_id.as_deref(),
                    sender_name: rec.get_str("employeeName").unwrap_or("Staff Member"),
                    occurred_at: msg.created,
                },
            )
            .await;
        }
    }
    Ok(())
}

async fn sync_live_delivery_statuses(ctx: &WorkerContext) -> Result<(), mongodb::error::Error> {
    let now = BsonDateTime::now();
    let stale_before = BsonDateTime::from_millis(now.timestamp_millis() - 12_000);
    let max_age_cutoff = BsonDateTime::from_millis(now.timestamp_millis() - 24 * 60 * 60 * 1000);

    let rec_coll = ctx.db.collection::<Document>("runrecipients");
    let runs_coll = ctx.db.collection::<Document>("campaignruns");

    let find_opts = FindOptions::builder()
        .sort(doc! { "sentAt": -1 })
        .limit(8)
        .build();

    let mut cursor = rec_coll
        .find(doc! {
            "status": { "$in": ["sent", "delivered"] },
            "sentAt": { "$gte": max_age_cutoff },
            "$or": [
                { "lastDeliveryPollAt": { "$exists": false } },
                { "lastDeliveryPollAt": bson::Bson::Null },
                { "lastDeliveryPollAt": { "$lte": stale_before } }
            ]
        })
        .with_options(find_opts)
        .await?;

    let mut touched_runs = std::collections::HashSet::new();

    while let Some(rec) = cursor.try_next().await? {
        let rec_id = match rec.get_str("recipientRecordId") {
            Ok(id) => id.to_string(),
            Err(_) => continue,
        };
        let run_id = match rec.get_str("runId") {
            Ok(id) => id.to_string(),
            Err(_) => continue,
        };
        let phone = match rec.get_str("normalizedPhone") {
            Ok(p) => p.to_string(),
            Err(_) => continue,
        };
        let local_msg_id = rec.get_str("localMessageId").unwrap_or("").to_string();
        let provider_msg_id = rec.get_str("providerMessageId").ok().map(|s| s.to_string());
        let sent_at = match rec.get_datetime("sentAt") {
            Ok(dt) => *dt,
            Err(_) => now,
        };

        let _ = rec_coll
            .update_one(
                doc! { "recipientRecordId": &rec_id },
                doc! { "$set": { "lastDeliveryPollAt": now } },
            )
            .await;

        let run_doc = runs_coll.find_one(doc! { "runId": &run_id }).await?;
        let Some(run) = run_doc else {
            continue;
        };
        if run.get_bool("isDemo").unwrap_or(false) {
            continue;
        }
        let template_name = run.get_str("providerTemplateName").unwrap_or("");

        if let Some(sync) = ctx
            .wati
            .check_message_delivery_status(
                &phone,
                &local_msg_id,
                provider_msg_id.as_deref(),
                template_name,
                sent_at,
            )
            .await
        {
            let mut set_doc = doc! { "updatedAt": now };
            if let Some(ref pmid) = sync.provider_message_id {
                set_doc.insert("providerMessageId", pmid);
            }
            if sync.state == "read" {
                set_doc.insert("status", "read");
                if rec.get_datetime("deliveredAt").is_err() {
                    set_doc.insert("deliveredAt", sync.occurred_at);
                }
                if rec.get_datetime("readAt").is_err() {
                    set_doc.insert("readAt", sync.occurred_at);
                }
            } else if sync.state == "delivered" && rec.get_str("status").unwrap_or("") != "read" {
                set_doc.insert("status", "delivered");
                if rec.get_datetime("deliveredAt").is_err() {
                    set_doc.insert("deliveredAt", sync.occurred_at);
                }
            } else if sync.state == "failed" && rec.get_datetime("deliveredAt").is_err() && rec.get_datetime("readAt").is_err() {
                set_doc.insert("status", "failed");
                if rec.get_datetime("failedAt").is_err() {
                    set_doc.insert("failedAt", sync.occurred_at);
                }
                if let Some(ref fc) = sync.failed_code {
                    set_doc.insert("lastErrorCode", fc);
                }
                if let Some(ref fr) = sync.failed_reason {
                    set_doc.insert("lastError", fr);
                }
                if let Some(ref fcat) = sync.failure_category {
                    set_doc.insert("failureCategory", fcat);
                }
            }

            let _ = rec_coll
                .update_one(doc! { "recipientRecordId": &rec_id }, doc! { "$set": set_doc })
                .await;
            touched_runs.insert(run_id);
        }
    }

    for run_id in touched_runs {
        let _ = recompute_run_metrics_and_completion(&ctx.db, &run_id).await;
    }

    Ok(())
}

async fn dispatch_run_batch(ctx: &WorkerContext, run: Document) -> Result<(), mongodb::error::Error> {
    let run_id = match run.get_str("runId") {
        Ok(id) => id.to_string(),
        Err(_) => return Ok(()),
    };
    let template_name = run
        .get_str("providerTemplateName")
        .unwrap_or("mapims_notice")
        .to_string();
    let broadcast_title = run.get_str("title").unwrap_or("MAPIMS Broadcast").to_string();
    let version_id = run.get_str("messageVersionId").unwrap_or("").to_string();

    // Load template parameters and fallback content from immutable MessageVersion
    let versions_coll = ctx.db.collection::<Document>("messageversions");
    let mut params: Vec<(String, String)> = Vec::new();
    let mut fallback = FallbackMessageContent::default();
    if let Ok(Some(ver)) = versions_coll.find_one(doc! { "versionId": &version_id }).await {
        if let Ok(ct) = ver.get_str("compiledText") {
            fallback.compiled_text = ct.to_string();
        }
        if let Ok(media_doc) = ver.get_document("mediaAttachment") {
            fallback.media_kind = media_doc.get_str("kind").ok().map(|s| s.to_string());
            fallback.media_file_name = media_doc.get_str("fileName").ok().map(|s| s.to_string());
            fallback.media_mime_type = media_doc.get_str("mimeType").ok().map(|s| s.to_string());
            fallback.media_url = media_doc.get_str("url").ok().map(|s| s.to_string());
        }
        if let Ok(arr) = ver.get_array("parameters") {
            for item in arr {
                if let Some(d) = item.as_document() {
                    if let (Ok(k), Ok(v)) = (d.get_str("name"), d.get_str("value")) {
                        if k == "1" && fallback.media_url.as_deref().is_some_and(|u| u.starts_with('/')) && v.starts_with("http") {
                            fallback.media_url = Some(v.to_string());
                        }
                        params.push((k.to_string(), v.to_string()));
                    }
                }
            }
        }
    }

    let rec_coll = ctx.db.collection::<Document>("runrecipients");
    let max_conc = ctx.rules.rules.retry_and_concurrency.max_concurrent_sends;

    // Drain due recipients in bounded-concurrency waves without sleeping between batches
    for _wave in 0..500 {
        let now = BsonDateTime::now();
        let lease_expiry = BsonDateTime::from_millis(now.timestamp_millis() + 30_000);

        let mut leased: Vec<Document> = Vec::new();
        for _ in 0..max_conc {
            let doc_opt = rec_coll
                .find_one_and_update(
                    doc! {
                        "runId": &run_id,
                        "$or": [
                            {
                                "status": "pending",
                                "$or": [
                                    { "nextAttemptAt": { "$exists": false } },
                                    { "nextAttemptAt": bson::Bson::Null },
                                    { "nextAttemptAt": { "$lte": now } }
                                ]
                            },
                            {
                                "status": "dispatching",
                                "leaseUntil": { "$lte": now }
                            }
                        ]
                    },
                    doc! {
                        "$set": {
                            "status": "dispatching",
                            "leaseUntil": lease_expiry,
                            "lastAttemptAt": now,
                            "updatedAt": now,
                        }
                    },
                )
                .return_document(ReturnDocument::After)
                .await?;

            match doc_opt {
                Some(d) => leased.push(d),
                None => break,
            }
        }

        if leased.is_empty() {
            break;
        }

        let mut handles = Vec::with_capacity(leased.len());
        for rec in leased {
            let permit = ctx.semaphore.clone().acquire_owned().await.unwrap();
            let ctx_clone = ctx.clone();
            let tmpl = template_name.clone();
            let b_title = broadcast_title.clone();
            let p_clone = params.clone();
            let fb_clone = fallback.clone();

            handles.push(tokio::spawn(async move {
                let _permit = permit;
                process_single_recipient(&ctx_clone, rec, &tmpl, &b_title, p_clone, &fb_clone).await;
            }));
        }
        for h in handles {
            let _ = h.await;
        }
    }

    recompute_run_metrics_and_completion(&ctx.db, &run_id).await?;
    Ok(())
}

async fn process_single_recipient(
    ctx: &WorkerContext,
    rec: Document,
    template_name: &str,
    broadcast_title: &str,
    params: Vec<(String, String)>,
    fallback: &FallbackMessageContent,
) {
    let rec_id = rec.get_str("recipientRecordId").unwrap_or("").to_string();
    let run_id = rec.get_str("runId").unwrap_or("").to_string();
    let employee_id = rec.get_str("employeeId").unwrap_or("").to_string();
    let phone = rec.get_str("normalizedPhone").unwrap_or("").to_string();
    let local_msg_id = rec.get_str("localMessageId").unwrap_or("").to_string();
    let retry_count = rec.get_i32("retryCount").unwrap_or(0) as u32;

    let rec_coll = ctx.db.collection::<Document>("runrecipients");
    let emp_coll = ctx.db.collection::<Document>("employees");
    let events_coll = ctx.db.collection::<Document>("providerevents");
    let now = BsonDateTime::now();

    // Dual-gate eligibility check directly before dispatch using shared rules
    if let Ok(Some(emp)) = emp_coll.find_one(doc! { "employeeId": &employee_id }).await {
        let active = emp.get_bool("active").unwrap_or(false);
        let consent = emp.get_str("consentStatus").unwrap_or("Unknown");
        if !ctx.rules.is_employee_eligible(active, consent, &phone) {
            let _ = rec_coll
                .update_one(
                    doc! { "recipientRecordId": &rec_id },
                    doc! {
                        "$set": {
                            "status": "failed",
                            "failedAt": now,
                            "lastErrorCode": "PRE_DISPATCH_EXCLUDED",
                            "lastError": "Excluded at dispatch gate: employee inactive, opted-out, or invalid phone number.",
                            "failureCategory": "excluded",
                            "leaseUntil": bson::Bson::Null,
                            "updatedAt": now,
                        }
                    },
                )
                .await;
            return;
        }
    }

    // Never send a duplicate if a providerMessageId was already recorded
    if let Ok(existing_pm_id) = rec.get_str("providerMessageId") {
        if !existing_pm_id.is_empty() {
            let _ = rec_coll
                .update_one(
                    doc! { "recipientRecordId": &rec_id, "status": "dispatching" },
                    doc! { "$set": { "status": "sent", "leaseUntil": bson::Bson::Null, "updatedAt": now } },
                )
                .await;
            return;
        }
    }

    let outcome = ctx
        .wati
        .send_template_message(&phone, template_name, broadcast_title, &local_msg_id, params, Some(fallback))
        .await;

    match outcome {
        SendOutcome::Accepted { provider_message_id } => {
            let _ = rec_coll
                .update_one(
                    doc! { "recipientRecordId": &rec_id },
                    doc! {
                        "$set": {
                            "status": "sent",
                            "providerMessageId": &provider_message_id,
                            "sentAt": now,
                            "leaseUntil": bson::Bson::Null,
                            "updatedAt": now,
                        }
                    },
                )
                .await;

            let _ = events_coll
                .insert_one(doc! {
                    "providerEventId": format!("ev_dispatch_{}", local_msg_id),
                    "eventType": "templateMessageSent_v2",
                    "runId": &run_id,
                    "runRecipientId": &rec_id,
                    "localMessageId": &local_msg_id,
                    "providerMessageId": &provider_message_id,
                    "templateName": template_name,
                    "occurredAt": now,
                    "source": if ctx.config.is_demo_mode() { "demo" } else { "dispatcher" },
                    "rawSummary": { "recipient": redact_phone(&phone), "status": "SENT" },
                    "createdAt": now,
                })
                .await;
        }
        SendOutcome::UncertainTimeout { reason } => {
            if ctx.rules.rules.retry_and_concurrency.reconcile_on_uncertain_timeout {
                let _ = rec_coll
                    .update_one(
                        doc! { "recipientRecordId": &rec_id },
                        doc! { "$set": { "status": "reconciling", "lastError": &reason, "updatedAt": now } },
                    )
                    .await;

                if let Some(found_id) = ctx.wati.reconcile_sent_message(&phone, &local_msg_id).await {
                    let _ = rec_coll
                        .update_one(
                            doc! { "recipientRecordId": &rec_id },
                            doc! {
                                "$set": {
                                    "status": "sent",
                                    "providerMessageId": &found_id,
                                    "sentAt": now,
                                    "leaseUntil": bson::Bson::Null,
                                    "updatedAt": now,
                                }
                            },
                        )
                        .await;
                    return;
                }
            }
            schedule_retry_or_fail(ctx, &rec_id, retry_count, "TIMEOUT", &reason).await;
        }
        SendOutcome::TransientFailure { code, message } => {
            schedule_retry_or_fail(ctx, &rec_id, retry_count, &code, &message).await;
        }
        SendOutcome::PermanentFailure { code, message } => {
            let (category, friendly) = humanize_failure_reason(&code, &message);
            let _ = rec_coll
                .update_one(
                    doc! { "recipientRecordId": &rec_id },
                    doc! {
                        "$set": {
                            "status": "failed",
                            "failedAt": now,
                            "lastErrorCode": &code,
                            "lastError": &friendly,
                            "failureCategory": category,
                            "leaseUntil": bson::Bson::Null,
                            "updatedAt": now,
                        }
                    },
                )
                .await;
        }
    }
}

async fn schedule_retry_or_fail(
    ctx: &WorkerContext,
    rec_id: &str,
    retry_count: u32,
    code: &str,
    message: &str,
) {
    let rec_coll = ctx.db.collection::<Document>("runrecipients");
    let now = BsonDateTime::now();
    let max_retries = ctx.rules.rules.retry_and_concurrency.max_retries;
    let (category, friendly) = humanize_failure_reason(code, message);

    if !ctx.rules.is_non_retryable_error(code) && retry_count < max_retries {
        let backoff = ctx.rules.backoff_secs_for_attempt(retry_count);
        let next_at = BsonDateTime::from_millis(now.timestamp_millis() + (backoff as i64) * 1000);
        let _ = rec_coll
            .update_one(
                doc! { "recipientRecordId": rec_id },
                doc! {
                    "$set": {
                        "status": "pending",
                        "retryCount": (retry_count + 1) as i32,
                        "nextAttemptAt": next_at,
                        "lastErrorCode": code,
                        "lastError": &friendly,
                        "failureCategory": category,
                        "leaseUntil": bson::Bson::Null,
                        "updatedAt": now,
                    }
                },
            )
            .await;
    } else {
        let _ = rec_coll
            .update_one(
                doc! { "recipientRecordId": rec_id },
                doc! {
                    "$set": {
                        "status": "failed",
                        "failedAt": now,
                        "lastErrorCode": code,
                        "lastError": &friendly,
                        "failureCategory": category,
                        "leaseUntil": bson::Bson::Null,
                        "updatedAt": now,
                    }
                },
            )
            .await;
    }
}

pub async fn recompute_run_metrics_and_completion(
    db: &Database,
    run_id: &str,
) -> Result<(), mongodb::error::Error> {
    let rec_coll = db.collection::<Document>("runrecipients");
    let replies_coll = db.collection::<Document>("inboundreplies");
    let runs_coll = db.collection::<Document>("campaignruns");

    let total_destinations = rec_coll.count_documents(doc! { "runId": run_id }).await? as i64;
    let sent_count = rec_coll
        .count_documents(doc! { "runId": run_id, "sentAt": { "$ne": bson::Bson::Null } })
        .await? as i64;
    let delivered_count = rec_coll
        .count_documents(doc! { "runId": run_id, "deliveredAt": { "$ne": bson::Bson::Null } })
        .await? as i64;
    let read_count = rec_coll
        .count_documents(doc! { "runId": run_id, "readAt": { "$ne": bson::Bson::Null } })
        .await? as i64;
    let failed_count = rec_coll
        .count_documents(doc! { "runId": run_id, "failedAt": { "$ne": bson::Bson::Null } })
        .await? as i64;
    let in_flight = rec_coll
        .count_documents(doc! {
            "runId": run_id,
            "status": { "$in": ["pending", "dispatching", "reconciling"] }
        })
        .await? as i64;
    let reply_count = replies_coll
        .count_documents(doc! { "runId": run_id, "attributionStatus": "attributed" })
        .await? as i64;

    let now = BsonDateTime::now();
    let mut set_doc = doc! {
        "metrics.totalDestinations": total_destinations,
        "metrics.sentCount": sent_count,
        "metrics.deliveredCount": delivered_count,
        "metrics.readCount": read_count,
        "metrics.failedCount": failed_count,
        "metrics.replyCount": reply_count,
        "updatedAt": now,
    };

    if in_flight == 0 && total_destinations > 0 {
        let succeeded_count = sent_count.saturating_sub(failed_count);
        let final_status = if failed_count == 0 {
            "Completed"
        } else if delivered_count > 0 || succeeded_count > 0 {
            "Partially failed"
        } else {
            "Needs attention"
        };
        set_doc.insert("status", final_status);
        set_doc.insert("completedAt", now);
        if final_status == "Needs attention" {
            set_doc.insert(
                "actionableError",
                "This message could not be delivered to any selected recipients. Check failure reasons in Reports.",
            );
        }
    }

    runs_coll
        .update_one(doc! { "runId": run_id }, doc! { "$set": set_doc })
        .await?;
    Ok(())
}
