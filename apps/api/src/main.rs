#[tokio::main]
async fn main() -> std::io::Result<()> {
    // Sign-in is always the identity provider. Without its settings the API
    // would accept no real token, so it does not start.
    if std::env::var_os("HTP_IDENTITY_ISSUER").is_none() {
        return Err(std::io::Error::other(
            "HTP_IDENTITY_ISSUER is required (see \"Sign-in and access\" in the README)",
        ));
    }
    let _telemetry = htp_api::telemetry::init().map_err(std::io::Error::other)?;
    let app = htp_api::app().layer(axum::middleware::from_fn(htp_api::telemetry::http));
    let address = std::env::var("BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:3000".to_owned());
    let listener = tokio::net::TcpListener::bind(&address).await?;

    println!("Listening on http://{}", listener.local_addr()?);
    // Stop on SIGTERM so the last spans, logs and metrics are flushed.
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            if let Ok(mut term) =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            {
                term.recv().await;
            } else {
                std::future::pending::<()>().await;
            }
        })
        .await
}
