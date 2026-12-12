use crate::config::AppConfig;
use crate::rules::{redact_phone, RulesEngine};
use bson::{doc, DateTime as BsonDateTime, Document};
use mongodb::Database;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone)]
pub enum SendOutcome {
    Accepted {
        provider_message_id: String,
    },
    UncertainTimeout {
        reason: String,
    },
    TransientFailure {
        code: String,
        message: String,
    },
    PermanentFailure {
        code: String,
        message: String,
    },
}

#[derive(Debug, Clone)]
pub struct InboundMessage {
    pub id: String,
    pub text: String,
    pub reply_context_id: Option<String>,
    pub created: BsonDateTime,
}

#[derive(Debug, Clone)]
pub struct TemplateCheckResult {
    pub status: String,
    pub rejection_reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DeliverySyncResult {
    pub state: String, // "delivered" | "read" | "failed"
    pub provider_message_id: Option<String>,
    pub failed_code: Option<String>,
    pub failed_reason: Option<String>,
    pub failure_category: Option<String>,
    pub occurred_at: BsonDateTime,
}

pub fn humanize_failure_reason(code: &str, raw_detail: &str) -> (&'static str, String) {
    let lower_code = code.trim().to_ascii_lowercase();
    let lower = raw_detail.trim().to_ascii_lowercase();

    if lower_code == "131026"
        || lower.contains("131026")
        || lower.contains("not registered")
        || lower.contains("not on whatsapp")
        || lower.contains("validwhatsappnumber")
        || lower.contains("does not have whatsapp")
        || lower.contains("invalid wa")
        || lower.contains("not a whatsapp")
        || lower.contains("no whatsapp account")
        || lower.contains("message undeliverable")
    {
        let extra = raw_detail.trim();
        let msg = if extra.is_empty() || extra.eq_ignore_ascii_case("message undeliverable") {
            "Not registered on WhatsApp (phone number is not active on WhatsApp)".to_string()
        } else {
            format!(
                "Not registered on WhatsApp / Undeliverable ({})",
                extra.replace("WATI", "WhatsApp gateway")
            )
        };
        return ("not_on_whatsapp", msg);
    }

    if lower_code == "131049" || lower.contains("131049") || lower.contains("ecosystem") || lower.contains("frequency cap") {
        return (
            "blocked_or_limit",
            "Delivery limited by Meta healthy ecosystem / frequency control".to_string(),
        );
    }

    if lower_code == "130472" || lower.contains("130472") || lower.contains("experiment") {
        return (
            "excluded",
            "Recipient number is excluded from Meta WhatsApp delivery experiment".to_string(),
        );
    }

    if lower_code == "131047" || lower.contains("131047") || lower.contains("re-engagement") {
        return (
            "window_closed",
            "Outside 24-hour conversation window — approved WhatsApp template required".to_string(),
        );
    }

    if lower_code == "131021" || lower.contains("131021") || lower.contains("same user") {
        return (
            "invalid_number",
            "Cannot send message to the sender business phone number".to_string(),
        );
    }

    if lower_code == "131048"
        || lower_code == "131056"
        || lower.contains("rate limit")
        || lower.contains("too many requests")
        || lower.contains("spam")
    {
        return (
            "rate_limited",
            "WhatsApp delivery rate limit exceeded; retry paused".to_string(),
        );
    }

    if lower_code == "pre_dispatch_excluded" {
        return (
            "excluded",
            "Excluded before send: employee inactive, opted out, or invalid phone format".to_string(),
        );
    }

    if (lower.contains("invalid") && (lower.contains("number") || lower.contains("phone") || lower.contains("target")))
        || lower_code == "invalid_number"
    {
        return (
            "invalid_number",
            "Invalid or unreachable WhatsApp phone number".to_string(),
        );
    }

    if lower.contains("template") && (lower.contains("reject") || lower.contains("pause") || lower.contains("disabl")) {
        return (
            "template_issue",
            "WhatsApp template was rejected, paused, or disabled by Meta".to_string(),
        );
    }

    let cleaned = raw_detail
        .trim()
        .replace("WATI", "WhatsApp gateway")
        .replace("wati", "WhatsApp gateway");
    if cleaned.is_empty() {
        ("gateway_error", "WhatsApp message delivery failed".to_string())
    } else {
        ("gateway_error", cleaned)
    }
}

#[derive(Clone)]
pub struct WatiClient {
    config: AppConfig,
    http: Client,
    rules: RulesEngine,
}

#[derive(Clone, Debug, Default)]
pub struct FallbackMessageContent {
    pub compiled_text: String,
    pub media_kind: Option<String>,
    pub media_file_name: Option<String>,
    pub media_mime_type: Option<String>,
    pub media_url: Option<String>,
}

#[derive(Serialize)]
struct WatiV3Param {
    name: String,
    value: String,
}

#[derive(Serialize)]
struct WatiV3Recipient {
    target: String,
    local_message_id: String,
    custom_params: Vec<WatiV3Param>,
}

#[derive(Serialize)]
struct WatiV3SendRequest {
    template_name: String,
    broadcast_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    channel_number: Option<String>,
    recipients: Vec<WatiV3Recipient>,
}

#[derive(Deserialize)]
struct WatiTemplatesResponse {
    #[serde(alias = "messageTemplates")]
    templates: Option<Vec<WatiTemplateItem>>,
}

#[derive(Deserialize)]
struct WatiTemplateItem {
    #[serde(alias = "elementName")]
    name: Option<String>,
    status: Option<String>,
    category: Option<String>,
    #[serde(rename = "rejectedReason", alias = "rejected_reason")]
    rejected_reason: Option<String>,
    reason: Option<String>,
}

fn utility_template_check(
    status: Option<String>,
    category: Option<&str>,
    reason: Option<String>,
) -> TemplateCheckResult {
    let status = status.unwrap_or_else(|| "PENDING".to_string()).trim().to_uppercase();
    match category.map(str::trim).filter(|value| !value.is_empty()) {
        Some(category) if !category.eq_ignore_ascii_case("UTILITY") => TemplateCheckResult {
            status: "REJECTED".to_string(),
            rejection_reason: Some(format!(
                "WhatsApp classified this template as {}. This app only sends Utility templates.",
                category.to_uppercase()
            )),
        },
        None if status == "APPROVED" => TemplateCheckResult {
            status: "PENDING".to_string(),
            rejection_reason: None,
        },
        _ => TemplateCheckResult { status, rejection_reason: reason },
    }
}

impl WatiClient {
    pub fn new(config: AppConfig, rules: RulesEngine) -> Result<Self, reqwest::Error> {
        let timeout_ms = rules.rules.retry_and_concurrency.request_timeout_ms;
        let http = Client::builder()
            .timeout(Duration::from_millis(timeout_ms))
            .build()?;
        Ok(Self {
            config,
            http,
            rules,
        })
    }

    fn base_origin(&self) -> String {
        if let Some(pos) = self.config.wati_api_base_url.find("://") {
            let rest = &self.config.wati_api_base_url[pos + 3..];
            if let Some(slash) = rest.find('/') {
                return self.config.wati_api_base_url[..pos + 3 + slash].to_string();
            }
        }
        self.config.wati_api_base_url.clone()
    }

    pub async fn check_template_status(
        &self,
        db: &Database,
        template_name: &str,
    ) -> TemplateCheckResult {
        let templates = db.collection::<Document>("providertemplates");
        let existing = templates
            .find_one(doc! { "templateName": template_name })
            .await
            .ok()
            .flatten();

        if self.config.is_demo_mode() {
            if self.config.has_waha() && self.check_waha_working().await {
            if let Some(ref doc) = existing {
                if doc.get_str("status").unwrap_or("").eq_ignore_ascii_case("APPROVED") {
                    return TemplateCheckResult {
                        status: "APPROVED".to_string(),
                        rejection_reason: None,
                    };
                }
            }
            // If WATI is rate-limited/failing on template lookup, fail over cleanly to WAHA
            tracing::warn!(template = %template_name, "WATI template check unavailable; WAHA fail-safe session is WORKING");
            return TemplateCheckResult {
                status: "APPROVED".to_string(),
                rejection_reason: None,
            };
        }

        if let Some(doc) = existing {
                let category = doc.get_str("category").ok();
                if category.is_some_and(|value| !value.eq_ignore_ascii_case("UTILITY")) {
                    return utility_template_check(None, category, None);
                }
                let status = doc
                    .get_str("status")
                    .unwrap_or("PENDING")
                    .to_uppercase();
                let reason = doc.get_str("rejectionReason").ok().map(|s| s.to_string());

                // Check simulated autoApproveAt timer in demo mode
                if status == "PENDING" {
                    if let Ok(auto_at) = doc.get_datetime("autoApproveAt") {
                        let now = BsonDateTime::now();
                        if auto_at.timestamp_millis() <= now.timestamp_millis() {
                            let _ = templates
                                .update_one(
                                    doc! { "templateName": template_name },
                                    doc! { "$set": { "status": "APPROVED", "reviewedAt": now } },
                                )
                                .await;
                            return TemplateCheckResult {
                                status: "APPROVED".to_string(),
                                rejection_reason: None,
                            };
                        }
                    }
                }
                return TemplateCheckResult {
                    status,
                    rejection_reason: reason,
                };
            }
            return TemplateCheckResult {
                status: "PENDING".to_string(),
                rejection_reason: None,
            };
        }

        // Live mode: if already approved via WAHA fail-safe, return APPROVED without hitting WATI
        if let Some(ref doc) = existing {
            let cached_status = doc.get_str("status").unwrap_or("PENDING").to_uppercase();
            if cached_status == "APPROVED" && doc.get_str("watiTemplateId").ok() == Some("waha_fallback") {
                return TemplateCheckResult {
                    status: "APPROVED".to_string(),
                    rejection_reason: None,
                };
            }
            if cached_status == "PENDING" {
                if let Ok(updated_at) = doc.get_datetime("updatedAt") {
                    let age_ms = BsonDateTime::now().timestamp_millis() - updated_at.timestamp_millis();
                    if age_ms >= 0 && age_ms < 8_000 {
                        return TemplateCheckResult {
                            status: cached_status,
                            rejection_reason: doc.get_str("rejectionReason").ok().map(|s| s.to_string()),
                        };
                    }
                }
            }
        }

        if !self.config.wati_api_base_url.is_empty() && !self.config.wati_api_token.is_empty() {
            let v3 = self.http
                .get(format!("{}/api/ext/v3/messageTemplates", self.base_origin()))
                .query(&[("page_number", "1"), ("page_size", "100")]);
            let v2 = self.http
                .get(format!("{}/api/v2/getMessageTemplates", self.config.wati_api_base_url))
                .query(&[("pageNumber", "1"), ("pageSize", "100"), ("name", template_name)]);
            let v1 = self.http
                .get(format!("{}/api/v1/getMessageTemplates", self.config.wati_api_base_url))
                .query(&[("pageNumber", "1"), ("pageSize", "100")]);

            for request in [v3, v2, v1] {
                let Ok(response) = request.bearer_auth(&self.config.wati_api_token).send().await else {
                    continue;
                };
                if !response.status().is_success() {
                    continue;
                }
                let Ok(parsed) = response.json::<WatiTemplatesResponse>().await else {
                    continue;
                };
                let Some(found) = parsed.templates.unwrap_or_default().into_iter()
                    .find(|template| template.name.as_deref() == Some(template_name))
                else {
                    continue;
                };
                let category = found.category.map(|value| value.trim().to_uppercase());
                let check = utility_template_check(
                    found.status,
                    category.as_deref(),
                    found.rejected_reason.or(found.reason),
                );
                let Some(category) = category.as_deref().filter(|value| !value.is_empty()) else {
                    // An approved status without a category must be verified by another endpoint.
                    if check.status == "PENDING" {
                        continue;
                    }
                    return check;
                };

                let now = BsonDateTime::now();
                let _ = templates.update_one(
                    doc! { "templateName": template_name },
                    doc! { "$set": {
                        "status": &check.status,
                        "category": category,
                        "rejectionReason": check.rejection_reason.as_deref(),
                        "reviewedAt": now,
                        "updatedAt": now,
                    }},
                ).await;
                return check;
            }
        }

        if self.config.has_waha() && self.check_waha_working().await {
            if let Some(ref doc) = existing {
                if doc.get_str("status").unwrap_or("").eq_ignore_ascii_case("APPROVED") {
                    return TemplateCheckResult {
                        status: "APPROVED".to_string(),
                        rejection_reason: None,
                    };
                }
            }
            // If WATI is rate-limited/failing on template lookup, fail over cleanly to WAHA
            tracing::warn!(template = %template_name, "WATI template check unavailable; WAHA fail-safe session is WORKING");
            return TemplateCheckResult {
                status: "APPROVED".to_string(),
                rejection_reason: None,
            };
        }

        if let Some(doc) = existing {
            let category = doc.get_str("category").ok();
            if category.is_some_and(|value| !value.eq_ignore_ascii_case("UTILITY")) {
                return utility_template_check(None, category, None);
            }
        }
        TemplateCheckResult {
            status: "PENDING".to_string(),
            rejection_reason: None,
        }
    }

    async fn check_waha_working(&self) -> bool {
        if !self.config.has_waha() {
            return false;
        }
        let url = format!("{}/api/sessions", self.config.waha_api_base_url);
        let Ok(resp) = self
            .http
            .get(&url)
            .header("X-Api-Key", &self.config.waha_api_key)
            .timeout(std::time::Duration::from_secs(6))
            .send()
            .await
        else {
            return false;
        };
        if !resp.status().is_success() {
            return false;
        }
        let Ok(val) = resp.json::<serde_json::Value>().await else {
            return false;
        };
        if let Some(arr) = val.as_array() {
            return arr.iter().any(|s| {
                s.get("name").and_then(|v| v.as_str()) == Some(self.config.waha_session.as_str())
                    && s.get("status")
                        .and_then(|v| v.as_str())
                        .is_some_and(|st| st.eq_ignore_ascii_case("WORKING"))
            });
        }
        false
    }

    async fn send_via_waha(
        &self,
        phone_e164: &str,
        local_message_id: &str,
        fallback: &FallbackMessageContent,
    ) -> SendOutcome {
        let digits: String = phone_e164.chars().filter(|c| c.is_ascii_digit()).collect();
        let chat_id = format!("{}@c.us", digits);
        let caption = fallback.compiled_text.trim();

        let (endpoint, body) = if let Some(ref media_url) = fallback.media_url {
            let kind = fallback.media_kind.as_deref().unwrap_or("document").to_lowercase();
            let filename = fallback
                .media_file_name
                .clone()
                .unwrap_or_else(|| if kind == "image" { "attachment.jpg".to_string() } else { "attachment.pdf".to_string() });
            let mimetype = fallback
                .media_mime_type
                .clone()
                .filter(|m| !m.is_empty() && m != "application/octet-stream")
                .unwrap_or_else(|| {
                    if kind == "image" {
                        if filename.to_lowercase().ends_with(".png") { "image/png".to_string() } else { "image/jpeg".to_string() }
                    } else if kind == "video" {
                        "video/mp4".to_string()
                    } else {
                        "application/pdf".to_string()
                    }
                });

            // If file is stored locally (/api/uploads/... or localhost), read & send as base64 data
            let mut base64_data: Option<String> = None;
            if let Some(pos) = media_url.find("/api/uploads/") {
                let is_local = media_url.starts_with('/')
                    || media_url.contains("localhost")
                    || media_url.contains("127.0.0.1");
                if is_local {
                    let rel = &media_url[pos + "/api/uploads/".len()..];
                    let safe_rel = rel.trim_start_matches('/').replace("..", "");
                    let disk_path = format!("/app/backend/uploads/{}", safe_rel);
                    if let Ok(bytes) = std::fs::read(&disk_path) {
                        use base64::Engine as _;
                        base64_data = Some(base64::engine::general_purpose::STANDARD.encode(&bytes));
                    }
                }
            }

            let file_obj = if let Some(b64) = base64_data {
                serde_json::json!({
                    "mimetype": mimetype,
                    "filename": filename,
                    "data": b64,
                })
            } else {
                serde_json::json!({
                    "mimetype": mimetype,
                    "filename": filename,
                    "url": media_url,
                })
            };

            if kind == "image" {
                (
                    format!("{}/api/sendImage", self.config.waha_api_base_url),
                    serde_json::json!({
                        "session": self.config.waha_session,
                        "chatId": chat_id,
                        "file": file_obj,
                        "caption": caption,
                    }),
                )
            } else {
                (
                    format!("{}/api/sendFile", self.config.waha_api_base_url),
                    serde_json::json!({
                        "session": self.config.waha_session,
                        "chatId": chat_id,
                        "file": file_obj,
                        "caption": caption,
                    }),
                )
            }
        } else {
            (
                format!("{}/api/sendText", self.config.waha_api_base_url),
                serde_json::json!({
                    "session": self.config.waha_session,
                    "chatId": chat_id,
                    "text": if caption.is_empty() { "Hospital notification" } else { caption },
                }),
            )
        };

        let resp = match self
            .http
            .post(&endpoint)
            .header("X-Api-Key", &self.config.waha_api_key)
            .json(&body)
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                return SendOutcome::TransientFailure {
                    code: "WAHA_NETWORK_ERROR".to_string(),
                    message: err.to_string(),
                };
            }
        };

        let status = resp.status();
        let json_val: serde_json::Value = resp.json().await.unwrap_or_else(|_| serde_json::json!({}));
        if status.is_success() {
            let msg_id = json_val
                .get("id")
                .or_else(|| json_val.get("key").and_then(|k| k.get("id")))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("waha_{}", local_message_id));
            tracing::info!(
                local_message_id = %local_message_id,
                recipient = %redact_phone(phone_e164),
                provider_message_id = %msg_id,
                "Message accepted via WAHA fail-safe"
            );
            return SendOutcome::Accepted {
                provider_message_id: msg_id,
            };
        }

        SendOutcome::TransientFailure {
            code: format!("WAHA_HTTP_{}", status.as_u16()),
            message: json_val
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("WAHA gateway error")
                .to_string(),
        }
    }

    pub async fn send_template_message(
        &self,
        phone_e164: &str,
        template_name: &str,
        broadcast_name: &str,
        local_message_id: &str,
        params: Vec<(String, String)>,
        fallback: Option<&FallbackMessageContent>,
    ) -> SendOutcome {
        let digits: String = phone_e164.chars().filter(|c| c.is_ascii_digit()).collect();

        // Strictly prevent real WATI HTTP sends in demo mode
        if self.config.is_demo_mode() {
            tracing::info!(
                local_message_id = %local_message_id,
                recipient = %redact_phone(phone_e164),
                template = %template_name,
                "Demo WATI dispatch simulated (real WATI sends disabled)"
            );
            return SendOutcome::Accepted {
                provider_message_id: format!("wamid.demo.{}", local_message_id),
            };
        }

        if self.config.wati_api_base_url.is_empty() || self.config.wati_api_token.is_empty() {
            return SendOutcome::PermanentFailure {
                code: "CONFIG_MISSING".to_string(),
                message: "WhatsApp Cloud API credentials are missing in live mode.".to_string(),
            };
        }

        let origin = self.base_origin();
        let url = format!("{}/api/ext/v3/messageTemplates/send", origin);
        let sanitized_params: Vec<WatiV3Param> = params
            .into_iter()
            .map(|(name, value)| WatiV3Param {
                name,
                value: self.rules.sanitize_param(&value),
            })
            .collect();

        let body = WatiV3SendRequest {
            template_name: template_name.to_string(),
            broadcast_name: broadcast_name.to_string(),
            channel_number: if self.config.wati_channel_number.is_empty() {
                None
            } else {
                Some(self.config.wati_channel_number.clone())
            },
            recipients: vec![WatiV3Recipient {
                target: digits,
                local_message_id: local_message_id.to_string(),
                custom_params: sanitized_params,
            }],
        };

        let resp = match self
            .http
            .post(&url)
            .bearer_auth(&self.config.wati_api_token)
            .json(&body)
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => {
                if err.is_timeout() {
                    if let Some(fb) = fallback {
                        if self.config.has_waha() {
                            tracing::warn!(local_message_id = %local_message_id, "WATI timed out; failing over to WAHA");
                            return self.send_via_waha(phone_e164, local_message_id, fb).await;
                        }
                    }
                    return SendOutcome::UncertainTimeout {
                        reason: "WhatsApp gateway HTTP request timed out; acceptance uncertain".to_string(),
                    };
                }
                if let Some(fb) = fallback {
                    if self.config.has_waha() {
                        tracing::warn!(local_message_id = %local_message_id, error = %err, "WATI network error; failing over to WAHA");
                        return self.send_via_waha(phone_e164, local_message_id, fb).await;
                    }
                }
                return SendOutcome::TransientFailure {
                    code: "NETWORK_ERROR".to_string(),
                    message: err.to_string(),
                };
            }
        };

        let status = resp.status();
        let json_val: serde_json::Value = resp.json().await.unwrap_or_else(|_| serde_json::json!({}));

        if status.is_success() {
            let explicit_fail = json_val.get("result").and_then(|v| v.as_bool()) == Some(false)
                || json_val.get("ok").and_then(|v| v.as_bool()) == Some(false)
                || json_val.get("validWhatsAppNumber").and_then(|v| v.as_bool()) == Some(false);
            let first_item = json_val
                .get("items")
                .and_then(|v| v.as_array())
                .and_then(|a| a.first());
            let item_invalid_wa = first_item
                .and_then(|x| x.get("validWhatsAppNumber"))
                .and_then(|v| v.as_bool())
                == Some(false);
            let item_error = first_item
                .and_then(|x| x.get("error").or_else(|| x.get("failedDetail")).or_else(|| x.get("reason")))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let has_errors = json_val
                .get("errors")
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false)
                || json_val
                    .get("failed")
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false);

            if explicit_fail || item_invalid_wa || has_errors || item_error.is_some() {
                let raw_err = if item_invalid_wa || json_val.get("validWhatsAppNumber").and_then(|v| v.as_bool()) == Some(false) {
                    item_error.unwrap_or_else(|| "Recipient phone number is not registered on WhatsApp".to_string())
                } else {
                    item_error
                        .or_else(|| {
                            json_val
                                .get("message")
                                .or_else(|| json_val.get("info"))
                                .or_else(|| json_val.get("error"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string())
                        })
                        .or_else(|| {
                            json_val
                                .get("errors")
                                .and_then(|v| v.as_array())
                                .and_then(|a| a.first())
                                .map(|e| e.get("message").or_else(|| e.get("reason")).and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or_else(|| e.to_string()))
                        })
                        .unwrap_or_else(|| json_val.to_string())
                };
                let raw_lower = raw_err.to_lowercase();
                if !item_invalid_wa
                    && (raw_lower.contains("template") || raw_lower.contains("not found") || raw_lower.contains("limit"))
                {
                    if let Some(fb) = fallback {
                        if self.config.has_waha() {
                            tracing::warn!(
                                local_message_id = %local_message_id,
                                error = %raw_err,
                                "WATI template rejected/missing; failing over to WAHA"
                            );
                            return self.send_via_waha(phone_e164, local_message_id, fb).await;
                        }
                    }
                }
                let (_cat, clean_msg) = humanize_failure_reason(
                    if item_invalid_wa { "131026" } else { "GATEWAY_REJECTED" },
                    &raw_err,
                );
                tracing::warn!(
                    local_message_id = %local_message_id,
                    recipient = %redact_phone(phone_e164),
                    response = %json_val,
                    "WhatsApp gateway returned failure payload inside 2xx send response"
                );
                return SendOutcome::PermanentFailure {
                    code: if item_invalid_wa { "131026".to_string() } else { "GATEWAY_REJECTED".to_string() },
                    message: clean_msg,
                };
            }

            let msg_id = json_val
                .get("id")
                .or_else(|| json_val.get("whatsappMessageId"))
                .or_else(|| json_val.get("localMessageId"))
                .or_else(|| {
                    first_item.and_then(|x| {
                        x.get("whatsappMessageId")
                            .or_else(|| x.get("id"))
                            .or_else(|| x.get("localMessageId"))
                    })
                })
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("wa_accepted_{}", local_message_id));

            tracing::info!(
                local_message_id = %local_message_id,
                recipient = %redact_phone(phone_e164),
                provider_message_id = %msg_id,
                "Live WhatsApp template message accepted"
            );
            return SendOutcome::Accepted {
                provider_message_id: msg_id,
            };
        }

        if status.as_u16() == 429 || status.is_server_error() {
            if let Some(fb) = fallback {
                if self.config.has_waha() {
                    tracing::warn!(
                        local_message_id = %local_message_id,
                        status = status.as_u16(),
                        "WATI returned {}; failing over to WAHA",
                        status.as_u16()
                    );
                    return self.send_via_waha(phone_e164, local_message_id, fb).await;
                }
            }
            return SendOutcome::TransientFailure {
                code: format!("HTTP_{}", status.as_u16()),
                message: format!("WhatsApp gateway temporary error HTTP {}", status.as_u16()),
            };
        }

        let err_msg = json_val
            .get("message")
            .or_else(|| json_val.get("info"))
            .and_then(|v| v.as_str())
            .unwrap_or("WhatsApp gateway rejected message")
            .to_string();
        let (_cat, clean_msg) = humanize_failure_reason(&format!("HTTP_{}", status.as_u16()), &err_msg);

        SendOutcome::PermanentFailure {
            code: format!("HTTP_{}", status.as_u16()),
            message: clean_msg,
        }
    }

    /// Reconciles uncertain HTTP timeouts against provider message history before retrying.
    pub async fn reconcile_sent_message(
        &self,
        phone_e164: &str,
        local_message_id: &str,
    ) -> Option<String> {
        if self.config.is_demo_mode() {
            return None;
        }
        let digits: String = phone_e164.chars().filter(|c| c.is_ascii_digit()).collect();
        let url = format!("{}/api/v1/getMessages/{}", self.config.wati_api_base_url, digits);
        let resp = self
            .http
            .get(&url)
            .bearer_auth(&self.config.wati_api_token)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let json_val: serde_json::Value = resp.json().await.ok()?;
        let items = json_val
            .get("messages")
            .and_then(|m| m.get("items"))
            .and_then(|i| i.as_array())?;

        for item in items {
            let item_local_id = item.get("localMessageId").and_then(|v| v.as_str());
            if item_local_id == Some(local_message_id) {
                return item
                    .get("whatsappMessageId")
                    .or_else(|| item.get("id"))
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
            }
        }
        None
    }

    /// Queries WATI per-recipient conversation history in live mode to reconcile DELIVERED / READ / FAILED statuses
    /// (essential when running locally without an inbound webhook tunnel).
    pub async fn check_message_delivery_status(
        &self,
        phone_e164: &str,
        local_message_id: &str,
        provider_message_id: Option<&str>,
        template_name: &str,
        sent_at: BsonDateTime,
    ) -> Option<DeliverySyncResult> {
        if self.config.is_demo_mode()
            || self.config.wati_api_base_url.is_empty()
            || self.config.wati_api_token.is_empty()
        {
            return None;
        }
        let digits: String = phone_e164.chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() {
            return None;
        }

        let url = format!("{}/api/v1/getMessages/{}?pageSize=10", self.config.wati_api_base_url, digits);
        let resp = self
            .http
            .get(&url)
            .bearer_auth(&self.config.wati_api_token)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }

        let json_val: serde_json::Value = resp.json().await.ok()?;
        let items = json_val
            .get("messages")
            .and_then(|m| m.get("items"))
            .and_then(|i| i.as_array())?;

        let sent_ms = sent_at.timestamp_millis();
        for item in items {
            let item_local = item.get("localMessageId").and_then(|v| v.as_str());
            let item_wamid = item.get("whatsappMessageId").and_then(|v| v.as_str());
            let item_id = item.get("id").and_then(|v| v.as_str());

            let exact_id_match = item_local == Some(local_message_id)
                || (provider_message_id.is_some()
                    && (item_wamid == provider_message_id || item_id == provider_message_id));

            let created_dt = item
                .get("created")
                .and_then(|v| v.as_str())
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());
            let created_ms = created_dt.map(|d| d.timestamp_millis());

            let event_desc = item.get("eventDescription").and_then(|v| v.as_str()).unwrap_or("");
            let template_window_match = !template_name.is_empty()
                && event_desc.contains(template_name)
                && created_ms
                    .map(|ms| ms >= sent_ms - 10_000 && ms <= sent_ms + 180_000)
                    .unwrap_or(false);

            if !exact_id_match && !template_window_match {
                continue;
            }

            let status_str = item
                .get("statusString")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_uppercase();
            let occurred_at = created_ms
                .map(BsonDateTime::from_millis)
                .unwrap_or_else(BsonDateTime::now);
            let matched_id = item_wamid
                .or(item_id)
                .map(|s| s.to_string());

            if status_str == "READ" {
                return Some(DeliverySyncResult {
                    state: "read".to_string(),
                    provider_message_id: matched_id,
                    failed_code: None,
                    failed_reason: None,
                    failure_category: None,
                    occurred_at,
                });
            }
            if status_str == "DELIVERED" {
                return Some(DeliverySyncResult {
                    state: "delivered".to_string(),
                    provider_message_id: matched_id,
                    failed_code: None,
                    failed_reason: None,
                    failure_category: None,
                    occurred_at,
                });
            }
            if status_str == "FAILED" || status_str == "UNDELIVERED" || status_str == "ERROR" {
                let raw_detail = item
                    .get("failedDetail")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim();
                let raw_code = item
                    .get("failedCode")
                    .and_then(|v| v.as_str())
                    .unwrap_or("DELIVERY_FAILED")
                    .trim();
                let detail_source = if raw_detail.is_empty() { event_desc } else { raw_detail };
                let (category, friendly) = humanize_failure_reason(raw_code, detail_source);
                return Some(DeliverySyncResult {
                    state: "failed".to_string(),
                    provider_message_id: matched_id,
                    failed_code: Some(raw_code.to_string()),
                    failed_reason: Some(friendly),
                    failure_category: Some(category.to_string()),
                    occurred_at,
                });
            }
        }
        None
    }

    /// Inbound messages (sent by the contact, not by us) from the WATI conversation with this number,
    /// newest first. Used to pick up replies when no webhook reaches this server.
    pub async fn fetch_inbound_messages(&self, phone_e164: &str) -> Option<Vec<InboundMessage>> {
        if self.config.is_demo_mode()
            || self.config.wati_api_base_url.is_empty()
            || self.config.wati_api_token.is_empty()
        {
            return None;
        }
        let digits: String = phone_e164.chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() {
            return None;
        }
        let url = format!("{}/api/v1/getMessages/{}?pageSize=20", self.config.wati_api_base_url, digits);
        let resp = self.http.get(&url).bearer_auth(&self.config.wati_api_token).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let json_val: serde_json::Value = resp.json().await.ok()?;
        let items = json_val.get("messages").and_then(|m| m.get("items")).and_then(|i| i.as_array())?;
        Some(
            items
                .iter()
                .filter(|item| {
                    item.get("eventType").and_then(|v| v.as_str()) == Some("message")
                        && item.get("owner").and_then(|v| v.as_bool()) == Some(false)
                })
                .filter_map(|item| {
                    let id = item.get("whatsappMessageId").and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .or_else(|| item.get("id").and_then(|v| v.as_str()))?
                        .to_string();
                    let created = item.get("created").and_then(|v| v.as_str())
                        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())?;
                    let text = item.get("text").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
                    let kind = item.get("type").and_then(|v| v.as_str()).unwrap_or("text");
                    Some(InboundMessage {
                        id,
                        text: if text.is_empty() && kind != "text" { format!("[{} message]", kind) } else { text },
                        reply_context_id: item.get("replyContextId").and_then(|v| v.as_str())
                            .map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
                        created: BsonDateTime::from_millis(created.timestamp_millis()),
                    })
                })
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn utility_approval_requires_verified_category() {
        let marketing = super::utility_template_check(Some("APPROVED".into()), Some("marketing"), None);
        assert_eq!(marketing.status, "REJECTED");
        assert!(marketing.rejection_reason.unwrap().contains("MARKETING"));
        assert_eq!(super::utility_template_check(Some("APPROVED".into()), None, None).status, "PENDING");
        assert_eq!(super::utility_template_check(Some("APPROVED".into()), Some("utility"), None).status, "APPROVED");
    }

    use super::humanize_failure_reason;

    #[test]
    fn maps_not_on_whatsapp_and_excludes_wati_brand_names() {
        let (cat, msg) = humanize_failure_reason("131026", "Message Undeliverable");
        assert_eq!(cat, "not_on_whatsapp");
        assert!(msg.contains("Not registered on WhatsApp"));

        let (cat2, msg2) = humanize_failure_reason("GATEWAY_REJECTED", "WATI rejected: number not registered on whatsapp");
        assert_eq!(cat2, "not_on_whatsapp");
        assert!(!msg2.contains("WATI"));

        let (cat3, _) = humanize_failure_reason("PRE_DISPATCH_EXCLUDED", "");
        assert_eq!(cat3, "excluded");
    }
}


