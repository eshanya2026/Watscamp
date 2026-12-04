use regex::Regex;
use serde::Deserialize;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct CampaignRules {
    pub version: String,
    pub timezone_default: String,
    pub dispatch_rules: DispatchRules,
    pub recipient_eligibility: RecipientEligibility,
    pub retry_and_concurrency: RetryAndConcurrency,
    pub parameter_sanitization: ParameterSanitization,
    pub reply_attribution: ReplyAttribution,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct DispatchRules {
    pub require_template_usable: bool,
    pub require_scheduled_time_arrived: bool,
    pub usable_template_statuses: Vec<String>,
    pub pending_template_statuses: Vec<String>,
    pub rejected_template_statuses: Vec<String>,
    pub claimable_run_statuses: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecipientEligibility {
    pub require_active: bool,
    pub allowed_consent_statuses: Vec<String>,
    #[serde(rename = "validE164Regex")]
    pub valid_e164_regex: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryAndConcurrency {
    pub max_concurrent_sends: usize,
    pub scheduler_poll_interval_ms: u64,
    pub max_retries: u32,
    pub backoff_seconds: Vec<u64>,
    pub request_timeout_ms: u64,
    pub reconcile_on_uncertain_timeout: bool,
    pub non_retryable_meta_error_codes: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParameterSanitization {
    pub replace_newlines_and_tabs_with_space: bool,
    pub collapse_consecutive_spaces: bool,
    pub max_param_length: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct ReplyAttribution {
    pub require_exact_context_match: bool,
    pub opt_out_keywords: Vec<String>,
}

#[derive(Clone)]
pub struct RulesEngine {
    pub rules: CampaignRules,
    phone_regex: Regex,
}

impl RulesEngine {
    pub fn load(path: &Path) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let candidates = vec![
            path.to_path_buf(),
            Path::new("../shared/campaign-rules.json").to_path_buf(),
            Path::new("shared/campaign-rules.json").to_path_buf(),
        ];

        for candidate in candidates {
            if candidate.exists() {
                let raw = fs::read_to_string(&candidate)?;
                let rules: CampaignRules = serde_json::from_str(&raw)?;
                let phone_regex = Regex::new(&rules.recipient_eligibility.valid_e164_regex)?;
                return Ok(Self { rules, phone_regex });
            }
        }
        Err(format!("Could not locate shared campaign-rules.json (tried {:?})", path).into())
    }

    pub fn is_template_usable(&self, status: &str) -> bool {
        let upper = status.trim().to_uppercase();
        self.rules
            .dispatch_rules
            .usable_template_statuses
            .iter()
            .any(|s| s == &upper)
    }

    pub fn is_template_rejected(&self, status: &str) -> bool {
        let upper = status.trim().to_uppercase();
        self.rules
            .dispatch_rules
            .rejected_template_statuses
            .iter()
            .any(|s| s == &upper)
    }

    pub fn is_valid_e164(&self, phone: &str) -> bool {
        self.phone_regex.is_match(phone.trim())
    }

    pub fn is_employee_eligible(&self, active: bool, consent_status: &str, normalized_phone: &str) -> bool {
        if self.rules.recipient_eligibility.require_active && !active {
            return false;
        }
        if !self
            .rules
            .recipient_eligibility
            .allowed_consent_statuses
            .iter()
            .any(|s| s == consent_status)
        {
            return false;
        }
        self.is_valid_e164(normalized_phone)
    }

    pub fn sanitize_param(&self, value: &str) -> String {
        let mut s = value.to_string();
        if self.rules.parameter_sanitization.replace_newlines_and_tabs_with_space {
            s = s.replace(['\r', '\n', '\t'], " ");
        }
        if self.rules.parameter_sanitization.collapse_consecutive_spaces {
            let mut prev_space = false;
            let mut collapsed = String::with_capacity(s.len());
            for ch in s.chars() {
                if ch.is_whitespace() {
                    if !prev_space {
                        collapsed.push(' ');
                        prev_space = true;
                    }
                } else {
                    collapsed.push(ch);
                    prev_space = false;
                }
            }
            s = collapsed;
        }
        let trimmed = s.trim();
        trimmed
            .chars()
            .take(self.rules.parameter_sanitization.max_param_length)
            .collect()
    }

    pub fn is_non_retryable_error(&self, code: &str) -> bool {
        self.rules
            .retry_and_concurrency
            .non_retryable_meta_error_codes
            .iter()
            .any(|c| c == code.trim())
    }

    pub fn backoff_secs_for_attempt(&self, retry_count: u32) -> u64 {
        let idx = retry_count as usize;
        self.rules
            .retry_and_concurrency
            .backoff_seconds
            .get(idx)
            .copied()
            .unwrap_or_else(|| {
                self.rules
                    .retry_and_concurrency
                    .backoff_seconds
                    .last()
                    .copied()
                    .unwrap_or(15)
            })
    }

    pub fn is_opt_out_keyword(&self, text: &str) -> bool {
        let upper = text.trim().to_uppercase();
        self.rules
            .reply_attribution
            .opt_out_keywords
            .iter()
            .any(|k| k == &upper)
    }
}

pub fn redact_phone(phone: &str) -> String {
    let digits: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() >= 4 {
        format!("[redacted-***{}]", &digits[digits.len() - 4..])
    } else {
        "[redacted-phone]".to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_shared_rules_and_enforces_eligibility() {
        let engine = RulesEngine::load(Path::new("../shared/campaign-rules.json"))
            .expect("should load shared campaign-rules.json");
        assert!(engine.is_template_usable("APPROVED"));
        assert!(engine.is_template_rejected("REJECTED"));
        assert!(!engine.is_template_usable("PENDING"));

        assert!(engine.is_employee_eligible(true, "Opted-In", "+919840000001"));
        assert!(!engine.is_employee_eligible(false, "Opted-In", "+919840000001"));
        assert!(!engine.is_employee_eligible(true, "Opted-Out", "+919840000001"));
        assert!(!engine.is_employee_eligible(true, "Opted-In", "12345"));

        assert_eq!(engine.sanitize_param("Line 1\n\n  Line 2\t!"), "Line 1 Line 2 !");
        assert!(engine.is_opt_out_keyword("stop"));
        assert_eq!(redact_phone("+919840000503"), "[redacted-***0503]");
    }
}
