//! Stores an inbound WhatsApp reply and links it to the campaign message it answers.
//! Shared by the WATI webhook and the conversation poller so both attribute replies the same way.

use crate::rules::redact_phone;
use crate::worker::recompute_run_metrics_and_completion;
use bson::{doc, DateTime as BsonDateTime, Document};
use futures::stream::TryStreamExt;
use mongodb::options::FindOptions;
use mongodb::Database;

/// A typed (not swipe-to-reply) message is linked to the latest campaign message sent to the same
/// number within this window before it.
const REPLY_WINDOW_MS: i64 = 72 * 60 * 60 * 1000;

pub struct InboundReply<'a> {
    /// The provider's id for the inbound message; used to skip replies already stored.
    pub provider_message_id: &'a str,
    pub phone: &'a str,
    pub text: &'a str,
    pub reply_context_id: Option<&'a str>,
    pub sender_name: &'a str,
    pub occurred_at: BsonDateTime,
}

/// Returns true when a new reply was stored.
pub async fn store_inbound_reply(db: &Database, reply: InboundReply<'_>) -> bool {
    let rec_coll = db.collection::<Document>("runrecipients");
    let replies_coll = db.collection::<Document>("inboundreplies");

    if let Ok(Some(_)) = replies_coll
        .find_one(doc! { "providerMessageId": reply.provider_message_id })
        .await
    {
        return false;
    }

    let mut matched: Option<Document> = None;
    let mut reason = String::new();

    // 1. Exact: WhatsApp's reply context names the outbound message (swipe-to-reply).
    if let Some(ctx_id) = reply.reply_context_id.filter(|s| !s.trim().is_empty()) {
        if let Ok(cursor) = rec_coll
            .find(doc! { "$or": [{ "providerMessageId": ctx_id }, { "localMessageId": ctx_id }] })
            .await
        {
            if let Ok(found) = cursor.try_collect::<Vec<Document>>().await {
                match found.len() {
                    1 => {
                        matched = found.into_iter().next();
                        reason = "Matched unique replyContextId to outbound message.".into();
                    }
                    0 => reason = "replyContextId did not match any known outbound campaign message.".into(),
                    _ => reason = "Ambiguous replyContextId matched multiple outbound messages; left unattributed.".into(),
                }
            }
        }
    }

    // 2. Typed reply: the latest campaign message sent to this number shortly before the reply.
    if matched.is_none() && reason.is_empty() {
        let digits: String = reply.phone.chars().filter(|c| c.is_ascii_digit()).collect();
        if !digits.is_empty() {
            let since = BsonDateTime::from_millis(reply.occurred_at.timestamp_millis() - REPLY_WINDOW_MS);
            let opts = FindOptions::builder().sort(doc! { "sentAt": -1 }).limit(1).build();
            if let Ok(cursor) = rec_coll
                .find(doc! {
                    "normalizedPhone": { "$in": [format!("+{}", digits), digits.clone()] },
                    "sentAt": { "$gte": since, "$lte": reply.occurred_at },
                })
                .with_options(opts)
                .await
            {
                if let Ok(found) = cursor.try_collect::<Vec<Document>>().await {
                    matched = found.into_iter().next();
                }
            }
        }
        reason = if matched.is_some() {
            "No reply context; matched the latest campaign message sent to this number within 72 hours.".into()
        } else {
            "No reply context and no campaign message sent to this number in the previous 72 hours.".into()
        };
    }

    let reply_id = format!("rep_{}", uuid::Uuid::new_v4().simple());
    let now = BsonDateTime::now();
    let Some(rec) = matched else {
        let _ = replies_coll
            .insert_one(doc! {
                "replyId": &reply_id,
                "providerMessageId": reply.provider_message_id,
                "attributionStatus": "unattributed",
                "attributionReason": &reason,
                "replyContextId": reply.reply_context_id,
                "senderPhoneMasked": redact_phone(reply.phone),
                "senderName": reply.sender_name,
                "replyText": if reply.text.is_empty() { "[Inbound message]" } else { reply.text },
                "repliedAt": reply.occurred_at,
                "createdAt": now,
            })
            .await;
        return true;
    };

    let run_id = rec.get_str("runId").unwrap_or("").to_string();
    let rec_id = rec.get_str("recipientRecordId").unwrap_or("").to_string();
    let emp_name = rec.get_str("employeeName").unwrap_or(reply.sender_name);
    let inserted = replies_coll
        .insert_one(doc! {
            "replyId": &reply_id,
            "providerMessageId": reply.provider_message_id,
            "runId": &run_id,
            "campaignId": rec.get_str("campaignId").unwrap_or(""),
            "runRecipientId": &rec_id,
            "employeeId": rec.get_str("employeeId").unwrap_or(""),
            "employeeName": emp_name,
            "departmentSnapshot": rec.get_str("departmentSnapshot").unwrap_or(""),
            "attributionStatus": "attributed",
            "attributionReason": &reason,
            "replyContextId": reply.reply_context_id,
            "senderPhoneMasked": redact_phone(reply.phone),
            "senderName": emp_name,
            "replyText": if reply.text.is_empty() { "[Reply]" } else { reply.text },
            "repliedAt": reply.occurred_at,
            "createdAt": now,
        })
        .await
        .is_ok();
    if inserted {
        if rec.get_datetime("repliedAt").is_err() {
            let _ = rec_coll
                .update_one(
                    doc! { "recipientRecordId": &rec_id },
                    doc! { "$set": { "repliedAt": reply.occurred_at, "updatedAt": now } },
                )
                .await;
        }
        let _ = recompute_run_metrics_and_completion(db, &run_id).await;
        tracing::info!(run_id = %run_id, sender = %redact_phone(reply.phone), "Stored attributed inbound reply");
    }
    inserted
}
