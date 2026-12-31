#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod db;
mod downloader;
mod exporter;
mod history_cold;
mod models;
mod rss;
mod server;
mod yinrss;

use db::AppDatabase;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::webview::NewWindowResponse;
use tauri::{WebviewUrl, WebviewWindowBuilder};
use tokio::net::TcpListener;

fn resolve_data_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("RSSREADER_DATA_DIR") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.trim().is_empty() {
            return PathBuf::from(appdata).join("rss-reader").join("data");
        }
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("data")
}

fn start_embedded_server(db: Arc<AppDatabase>) -> Result<u16, String> {
    let preferred_port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(13456);

    let (tx, rx) = std::sync::mpsc::channel::<Result<u16, String>>();
    std::thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
        {
            Ok(r) => r,
            Err(e) => {
                let _ = tx.send(Err(format!("tokio runtime: {e}")));
                return;
            }
        };
        rt.block_on(async move {
            let listener = match TcpListener::bind(("127.0.0.1", preferred_port)).await {
                Ok(l) => l,
                Err(_) => match TcpListener::bind(("127.0.0.1", 0)).await {
                    Ok(l) => l,
                    Err(e) => {
                        let _ = tx.send(Err(format!("bind port failed: {e}")));
                        return;
                    }
                },
            };
            let port = listener.local_addr().map(|a| a.port()).unwrap_or(preferred_port);
            let state = server::create_state(db, port);
            let router = server::build_router(state);
            let _ = tx.send(Ok(port));
            let _ = axum::serve(listener, router).await;
        });
    });

    rx.recv()
        .map_err(|_| "server boot channel closed".to_string())?
}

fn is_external_http(url: &url::Url) -> bool {
    if url.scheme() != "http" && url.scheme() != "https" {
        return false;
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    host != "127.0.0.1" && host != "localhost"
}

fn main() {
    let data_dir = resolve_data_dir();
    let db = Arc::new(AppDatabase::open(data_dir.clone()).expect("failed to initialize RSS Reader SQLite database"));
    let port = start_embedded_server(db.clone()).expect("failed to start embedded HTTP server");
    let app_url = url::Url::parse(&format!("http://127.0.0.1:{}/", port)).expect("valid local URL");

    if std::env::var("RSSREADER_TAURI_SMOKE").ok().as_deref() == Some("1") {
        if let Ok(out_path) = std::env::var("RSSREADER_SMOKE_OUT") {
            let payload = serde_json::json!({
                "ok": true,
                "port": port,
                "dataDir": data_dir.to_string_lossy(),
                "runtime": "tauri-2-rust"
            });
            let _ = std::fs::write(out_path, payload.to_string());
        }
    }

    let db_for_exit = db.clone();
    tauri::Builder::default()
        .setup(move |app| {
            let mut win_builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::External(app_url.clone()))
                    .title("RSS阅读器")
                    .inner_size(1360.0, 860.0)
                    .min_inner_size(420.0, 620.0)
                    .on_navigation(|nav_url| {
                        if is_external_http(nav_url) {
                            let _ = open::that(nav_url.as_str());
                            return false;
                        }
                        true
                    })
                    .on_new_window(|new_url, _| {
                        if is_external_http(&new_url) {
                            let _ = open::that(new_url.as_str());
                        }
                        NewWindowResponse::Deny
                    });

            if let Ok(wv_data) = std::env::var("RSSREADER_WEBVIEW_DATA_DIR") {
                if !wv_data.trim().is_empty() {
                    win_builder = win_builder.data_directory(PathBuf::from(wv_data));
                }
            }

            let _win = win_builder.build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building RSS Reader Tauri application")
        .run(move |_app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                db_for_exit.checkpoint_close();
            }
        });
}
