use crate::rules::redact_phone;
use crate::wati::humanize_failure_reason;
use crate::worker::{recompute_run_metrics_and_completion, WorkerContext};
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::Json;
use bson::{doc, DateTime as BsonDateTime, Document};
use chrono::{DateTime, Utc};
use futures::stream::TryStreamExt;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

fn verify_webhook_secret(headers: &HeaderMap, raw_body: &[u8], secret: &str) -> bool {
    if secret.trim().is_empty() {
        return true;
    }
    if let Some(hdr) = headers.get("x-webhook-secret").and_then(|v| v.to_str().ok()) {
        if hdr == secret {
            return true;
        }
    }
    if let Some(sig) = headers
        .get("x-wati-signature")
        .or_else(|| headers.get("x-hub-signature-256"))
        .and_then(|v| v.to_str().ok())
    {
        let clean_sig = sig.strip_prefix("sha256=").unwrap_or(sig);
        if let Ok(mut mac) = HmacSha256::new_from_slice(secret.as_bytes()) {
            mac.update(raw_body);
            let expected = hex::encode(mac.finalize().into_bytes());
            return clean_sig.eq_ignore_ascii_case(&expected);
        }
    }
    false
}

fn parse_event_timestamp(payload: &Value) -> BsonDateTime {
    if let Some(ts_str) = payload
        .get("timestamp")
        .or_else(|| payload.get("created"))
        .and_then(|v| v.as_str())
    {
        if let Ok(secs) = ts_str.parse::<i64>() {
            return BsonDateTime::from_millis(secs * 1000);
        }
        if let Ok(dt) = DateTime::parse_from_rfc3339(ts_str) {
            return BsonDateTime::from_millis(dt.timestamp_millis());
        }
    }
    if let Some(secs) = payload.get("timestamp").and_then(|v| v.as_i64()) {
        return BsonDateTime::from_millis(secs * 1000);
    }
    BsonDateTime::from_millis(Utc::now().timestamp_millis())
}

fn compute_provider_event_id(payload: &Value, event_type: &str) -> String {
    if let Some(explicit) = payload.get("eventId").and_then(|v| v.as_str()) {
        if !explicit.is_empty() {
            return explicit.to_string();
        }
    }
    if let Some(id) = payload.get("id").and_then(|v| v.as_str()) {
        if !id.is_empty() {
            return format!("{}:{}", event_type, id);
        }
    }
    let mut hasher = Sha256::new();
    hasher.update(event_type.as_bytes());
    hasher.update(
        payload
            .get("whatsappMessageId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .as_bytes(),
    );
    hasher.update(
        payload
            .get("localMessageId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .as_bytes(),
    );
    hasher.update(
        payload
            .get("timestamp")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .as_bytes(),
    );
    format!("hash_{}", hex::encode(hasher.finalize()))
}

pub async fn handle_wati_webhook(
    State(ctx): State<WorkerContext>,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    if !verify_webhook_secret(&headers, &body, &ctx.config.wati_webhook_secret) {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "message": "Invalid webhook signature" })),
        );
    }

    let payload: Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "success": false, "message": "Malformed JSON payload" })),
            );
        }
    };

    let event_type = payload
        .get("eventType")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let occurred_at = parse_event_timestamp(&payload);
    let provider_event_id = compute_provider_event_id(&payload, &event_type);

    let local_msg_id = payload
        .get("localMessageId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let wamid = payload
        .get("whatsappMessageId")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    // Idempotent insert into providerevents (unique index on providerEventId prevents replay double-counting)
    let events_coll = ctx.db.collection::<Document>("providerevents");
    let event_doc = doc! {
        "providerEventId": &provider_event_id,
        "eventType": &event_type,
        "localMessageId": local_msg_id.as_deref(),
        "providerMessageId": wamid.as_deref(),
        "templateName": payload.get("templateName").and_then(|v| v.as_str()),
        "occurredAt": occurred_at,
        "source": "webhook",
        "rawSummary": {
            "statusString": payload.get("statusString").and_then(|v| v.as_str()).unwrap_or(""),
        },
        "createdAt": BsonDateTime::now(),
    };

    if let Err(err) = events_coll.insert_one(event_doc).await {
        let msg = err.to_string();
        if msg.contains("E11000") || msg.contains("duplicate key") {
            return (
                StatusCode::OK,
                Json(json!({ "success": true, "deduplicated": true, "providerEventId": provider_event_id })),
            );
        }
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "success": false, "message": "Failed to persist provider event" })),
        );
    }

    // Route webhook by event type
    if event_type == "templateReviewed" {
        process_template_reviewed(&ctx, &payload, occurred_at).await;
    } else if event_type.starts_with("templateMessageSent")
        || event_type.starts_with("sentMessageDELIVERED")
        || event_type.starts_with("sentMessageREAD")
        || event_type.starts_with("templateMessageFailed")
    {
        process_delivery_status(&ctx, &event_type, &payload, local_msg_id, wamid, occurred_at).await;
    } else if event_type == "message" || event_type.starts_with("sentMessageREPLIED") {
        process_inbound_reply(&ctx, &payload, wamid, occurred_at).await;
    }

    (
        StatusCode::OK,
        Json(json!({ "success": true, "deduplicated": false, "providerEventId": provider_event_id })),
    )
}

async fn process_template_reviewed(ctx: &WorkerContext, payload: &Value, occurred_at: BsonDateTime) {
    let template_name = match payload.get("templateName").and_then(|v| v.as_str()) {
        Some(n) if !n.is_empty() => n,
        _ => return,
    };

    let status_str = payload
        .get("statusString")
        .and_then(|v| v.as_str())
        .map(|s| s.to_uppercase())
        .unwrap_or_else(|| match payload.get("newTemplateStatus").and_then(|v| v.as_i64()) {
            Some(2) => "APPROVED".to_string(),
            Some(3) => "REJECTED".to_string(),
            Some(4) => "DELETED".to_string(),
            Some(6) => "DISABLED".to_string(),
            Some(7) => "PAUSED".to_string(),
            _ => "PENDING".to_string(),
        });

    let reason = payload.get("reason").and_then(|v| v.as_str());
    let tmpl_coll = ctx.db.collection::<Document>("providertemplates");
    let _ = tmpl_coll
        .update_one(
            doc! { "templateName": template_name },
            doc! {
                "$set": {
                    "status": &status_str,
                    "rejectionReason": reason,
                    "reviewedAt": occurred_at,
                    "updatedAt": BsonDateTime::now(),
                }
            },
        )
        .await;

    // Wake scheduler immediately so runs awaiting approval whose scheduled time arrived start right away
    ctx.notify.notify_one();
}

async fn process_delivery_status(
    ctx: &WorkerContext,
    event_type: &str,
    payload: &Value,
    local_msg_id: Option<String>,
    wamid: Option<String>,
    occurred_at: BsonDateTime,
) {
    let rec_coll = ctx.db.collection::<Document>("runrecipients");

    let mut or_filters = Vec::new();
    if let Some(ref lmid) = local_msg_id {
        if !lmid.is_empty() {
            or_filters.push(doc! { "localMessageId": lmid });
        }
    }
    if let Some(ref wid) = wamid {
        if !wid.is_empty() {
            or_filters.push(doc! { "providerMessageId": wid });
        }
    }
    if or_filters.is_empty() {
        return;
    }

    let recipient = match rec_coll.find_one(doc! { "$or": or_filters }).await.ok().flatten() {
        Some(r) => r,
        None => return,
    };

    let rec_id = recipient.get_str("recipientRecordId").unwrap_or("").to_string();
    let run_id = recipient.get_str("runId").unwrap_or("").to_string();
    let cur_status = recipient.get_str("status").unwrap_or("pending");

    let mut set_doc = doc! { "updatedAt": BsonDateTime::now() };
    if let Some(ref wid) = wamid {
        if !wid.is_empty() {
            set_doc.insert("providerMessageId", wid);
        }
    }

    if event_type.starts_with("templateMessageSent") {
        if recipient.get_datetime("sentAt").is_err() {
            set_doc.insert("sentAt", occurred_at);
        }
        if matches!(cur_status, "pending" | "dispatching" | "reconciling") {
            set_doc.insert("status", "sent");
        }
    } else if event_type.starts_with("sentMessageDELIVERED") {
        if recipient.get_datetime("sentAt").is_err() {
            set_doc.insert("sentAt", occurred_at);
        }
        if recipient.get_datetime("deliveredAt").is_err() {
            set_doc.insert("deliveredAt", occurred_at);
        }
        if matches!(cur_status, "pending" | "dispatching" | "reconciling" | "sent") {
            set_doc.insert("status", "delivered");
        }
    } else if event_type.starts_with("sentMessageREAD") {
        if recipient.get_datetime("sentAt").is_err() {
            set_doc.insert("sentAt", occurred_at);
        }
        if recipient.get_datetime("deliveredAt").is_err() {
            set_doc.insert("deliveredAt", occurred_at);
        }
        if recipient.get_datetime("readAt").is_err() {
            set_doc.insert("readAt", occurred_at);
        }
        set_doc.insert("status", "read");
    } else if event_type.starts_with("templateMessageFailed") {
        if recipient.get_datetime("failedAt").is_err() && !matches!(cur_status, "delivered" | "read") {
            set_doc.insert("failedAt", occurred_at);
            set_doc.insert("status", "failed");
            let fc = payload.get("failedCode").and_then(|v| v.as_str()).unwrap_or("DELIVERY_FAILED");
            let fd = payload.get("failedDetail").and_then(|v| v.as_str()).unwrap_or("");
            let (category, friendly) = humanize_failure_reason(fc, fd);
            set_doc.insert("lastErrorCode", fc);
            set_doc.insert("lastError", friendly);
            set_doc.insert("failureCategory", category);
        }
    }

    let _ = rec_coll
        .update_one(doc! { "recipientRecordId": &rec_id }, doc! { "$set": set_doc })
        .await;

    let _ = recompute_run_metrics_and_completion(&ctx.db, &run_id).await;
}

async fn process_inbound_reply(
    ctx: &WorkerContext,
    payload: &Value,
    wamid: Option<String>,
    occurred_at: BsonDateTime,
) {
    let text = payload
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let wa_id = payload
        .get("waId")
        .or_else(|| payload.get("senderPhone"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let sender_name = payload
        .get("senderName")
        .and_then(|v| v.as_str())
        .unwrap_or("Staff Member");
    let reply_context_id = payload
        .get("replyContextId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // Handle STOP / UNSUBSCRIBE opt-out keywords automatically
    let digits: String = wa_id.chars().filter(|c| c.is_ascii_digit()).collect();
    if !text.is_empty() && ctx.rules.is_opt_out_keyword(&text) && !digits.is_empty() {
        let e164 = format!("+{}", digits);
        let emp_coll = ctx.db.collection::<Document>("employees");
        let _ = emp_coll
            .update_many(
                doc! { "normalizedPhone": &e164 },
                doc! { "$set": { "consentStatus": "Opted-Out", "updatedAt": BsonDateTime::now() } },
            )
            .await;
        tracing::info!(sender = %redact_phone(wa_id), "Processed STOP/UNSUBSCRIBE opt-out keyword");
    }

    let rec_coll = ctx.db.collection::<Document>("runrecipients");
    let replies_coll = ctx.db.collection::<Document>("inboundreplies");

    let provider_msg_id = wamid.unwrap_or_else(|| format!("inbound_{}", uuid::Uuid::new_v4()));

    // Strict context-based attribution: NEVER guess when replyContextId is missing or ambiguous
    let mut matched_recipient: Option<Document> = None;
    let mut attribution_reason = "No verified replyContextId present in webhook payload.".to_string();

    if let Some(ref ctx_id) = reply_context_id {
        if let Ok(cursor) = rec_coll
            .find(doc! {
                "$or": [
                    { "providerMessageId": ctx_id },
                    { "localMessageId": ctx_id }
                ]
            })
            .await
        {
            if let Ok(found) = cursor.try_collect::<Vec<Document>>().await {
                if found.len() == 1 {
                    matched_recipient = found.into_iter().next();
                    attribution_reason = "Matched unique replyContextId to outbound message.".to_string();
                } else if found.len() > 1 {
                    attribution_reason = "Ambiguous replyContextId matched multiple outbound messages; left unattributed.".to_string();
                } else {
                    attribution_reason = "replyContextId did not match any known outbound campaign message.".to_string();
                }
            }
        }
    }

    let reply_id = format!("rep_{}", uuid::Uuid::new_v4().simple());
    if let Some(rec) = matched_recipient {
        let run_id = rec.get_str("runId").unwrap_or("").to_string();
        let campaign_id = rec.get_str("campaignId").unwrap_or("").to_string();
        let rec_id = rec.get_str("recipientRecordId").unwrap_or("").to_string();
        let emp_id = rec.get_str("employeeId").unwrap_or("").to_string();
        let emp_name = rec.get_str("employeeName").unwrap_or(sender_name);
        let dept = rec.get_str("departmentSnapshot").unwrap_or("");

        let insert_res = replies_coll
            .insert_one(doc! {
                "replyId": &reply_id,
                "providerMessageId": &provider_msg_id,
                "runId": &run_id,
                "campaignId": &campaign_id,
                "runRecipientId": &rec_id,
                "employeeId": &emp_id,
                "employeeName": emp_name,
                "departmentSnapshot": dept,
                "attributionStatus": "attributed",
                "attributionReason": &attribution_reason,
                "replyContextId": reply_context_id.as_deref(),
                "senderPhoneMasked": redact_phone(wa_id),
                "senderName": emp_name,
                "replyText": if text.is_empty() { "[Reply]" } else { &text },
                "repliedAt": occurred_at,
                "createdAt": BsonDateTime::now(),
            })
            .await;

        if insert_res.is_ok() {
            if rec.get_datetime("repliedAt").is_err() {
                let _ = rec_coll
                    .update_one(
                        doc! { "recipientRecordId": &rec_id },
                        doc! { "$set": { "repliedAt": occurred_at, "updatedAt": BsonDateTime::now() } },
                    )
                    .await;
            }
            let _ = recompute_run_metrics_and_completion(&ctx.db, &run_id).await;
        }
    } else {
        let _ = replies_coll
            .insert_one(doc! {
                "replyId": &reply_id,
                "providerMessageId": &provider_msg_id,
                "attributionStatus": "unattributed",
                "attributionReason": &attribution_reason,
                "replyContextId": reply_context_id.as_deref(),
                "senderPhoneMasked": redact_phone(wa_id),
                "senderName": sender_name,
                "replyText": if text.is_empty() { "[Inbound message]" } else { &text },
                "repliedAt": occurred_at,
                "createdAt": BsonDateTime::now(),
            })
            .await;
    }
}
