mod config;
mod replies;
mod rules;
mod wati;
mod webhook;
mod worker;

use crate::config::AppConfig;
use crate::rules::RulesEngine;
use crate::wati::WatiClient;
use crate::webhook::{handle_waha_webhook, handle_wati_webhook};
use crate::worker::{run_scheduler_loop, WorkerContext};
use axum::extract::State;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use mongodb::Client as MongoClient;
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::sync::{Notify, Semaphore};
use tracing_subscriber::EnvFilter;

async fn health(State(ctx): State<WorkerContext>) -> impl IntoResponse {
    Json(json!({
        "status": "healthy",
        "service": "watscamp-rust-dispatcher",
        "rulesVersion": ctx.rules.rules.version,
        "demoMode": ctx.config.is_demo_mode(),
        "maxConcurrentSends": ctx.rules.rules.retry_and_concurrency.max_concurrent_sends,
    }))
}

async fn wake_scheduler(State(ctx): State<WorkerContext>) -> impl IntoResponse {
    ctx.notify.notify_one();
    Json(json!({ "ok": true, "woken": true }))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let config = AppConfig::from_env();
    let rules = RulesEngine::load(&config.rules_path)?;
    let wati = WatiClient::new(config.clone(), rules.clone())?;

    let mongo_client = MongoClient::with_uri_str(&config.mongodb_uri).await?;
    let db = mongo_client
        .default_database()
        .unwrap_or_else(|| mongo_client.database("mapims_watscamp"));

    let max_conc = rules.rules.retry_and_concurrency.max_concurrent_sends.max(1);
    let ctx = WorkerContext {
        db,
        rules,
        wati,
        config: config.clone(),
        notify: Arc::new(Notify::new()),
        semaphore: Arc::new(Semaphore::new(max_conc)),
    };

    tokio::spawn(run_scheduler_loop(ctx.clone()));

    let app = Router::new()
        .route("/health", get(health))
        .route("/internal/dispatch/wake", post(wake_scheduler))
        .route("/webhooks/wati", post(handle_wati_webhook))
        .route("/webhooks/waha", post(handle_waha_webhook))
        .with_state(ctx);

    let addr: SocketAddr = format!("{}:{}", config.host, config.port).parse()?;
    tracing::info!("Rust WATI dispatcher & webhook server listening on http://{}", addr);

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;

    Ok(())
}

