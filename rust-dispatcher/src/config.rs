use std::env;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub host: String,
    pub port: u16,
    pub mongodb_uri: String,
    pub wati_mode: String,
    pub wati_api_base_url: String,
    pub wati_api_token: String,
    pub wati_channel_number: String,
    pub wati_webhook_secret: String,
    pub rules_path: PathBuf,
}

impl AppConfig {
    pub fn from_env() -> Self {
        let _ = dotenvy::from_filename("../.env");
        let _ = dotenvy::dotenv();

        let rules_path = env::var("CAMPAIGN_RULES_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|_| PathBuf::from("../shared/campaign-rules.json"));

        Self {
            host: env::var("RUST_HOST").unwrap_or_else(|_| "127.0.0.1".to_string()),
            port: env::var("RUST_PORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(4010),
            mongodb_uri: env::var("MONGODB_URI")
                .unwrap_or_else(|_| "mongodb://127.0.0.1:27027/mapims_watscamp".to_string()),
            wati_mode: env::var("WATI_MODE")
                .unwrap_or_else(|_| "demo".to_string())
                .to_lowercase(),
            wati_api_base_url: env::var("WATI_API_BASE_URL")
                .unwrap_or_default()
                .trim_end_matches('/')
                .to_string(),
            wati_api_token: env::var("WATI_API_TOKEN").unwrap_or_default(),
            wati_channel_number: env::var("WATI_CHANNEL_NUMBER").unwrap_or_default(),
            wati_webhook_secret: env::var("WATI_WEBHOOK_SECRET").unwrap_or_default(),
            rules_path,
        }
    }

    pub fn is_demo_mode(&self) -> bool {
        self.wati_mode != "live"
    }
}

