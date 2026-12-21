//! Internal address and OSM detail service. Only the API calls these routes.
mod api;
mod index;
mod snapshot;

use anyhow::Result;
use arc_swap::ArcSwapOption;
use axum::{
    Json, Router,
    extract::{OriginalUri, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::json;
use snapshot::{Generation, Inputs, Snapshot};
use std::{
    collections::HashMap,
    env,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::Semaphore;

type Gol = regol::Library<regol::source::MappedFile>;

struct Service {
    current: ArcSwapOption<Snapshot>,
    stale: AtomicBool,
    slots: Arc<Semaphore>,
}

impl Service {
    fn refresh(&self, inputs: &Inputs, generation: Result<Generation>) -> Result<()> {
        if self.current.load().is_none() {
            match inputs.restore() {
                Ok(Some(snapshot)) => {
                    self.stale.store(true, Ordering::Release);
                    eprintln!("Reopened geors with {}", snapshot.name());
                    self.current.store(Some(Arc::new(snapshot)));
                }
                Ok(None) => {}
                Err(err) => eprintln!("Cannot reuse geors data: {err:#}"),
            }
        }
        let current = self.current.load_full();
        if let Some(snapshot) = inputs.refresh(current.as_deref(), &self.stale, generation?)? {
            eprintln!("Serving geors with {}", snapshot.name());
            let next = Arc::new(snapshot);
            self.current.store(Some(next.clone()));
            if let Err(e) = inputs.clean(Some(&next.dir)) {
                eprintln!("Cannot remove retired pair: {e:#}");
            }
        }
        Ok(())
    }
}

async fn status(State(s): State<Arc<Service>>) -> Response {
    match s.current.load_full() {
        Some(pair) => {
            Json(json!({"gol":pair.name(),"stale":s.stale.load(Ordering::Acquire)})).into_response()
        }
        None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}

async fn handle(
    State(s): State<Arc<Service>>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let Some(pair) = s.current.load_full() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let Ok(slot) = s.slots.clone().try_acquire_owned() else {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };
    let lang = headers
        .get("accept-language")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("en")
        .split([',', ';', '-'])
        .next()
        .unwrap_or("en")
        .to_lowercase();
    match tokio::task::spawn_blocking(move || {
        let _slot = slot;
        api::answer(&pair, uri.path(), &params, &lang)
    })
    .await
    {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(e)) if e.is::<api::BadRequest>() => StatusCode::BAD_REQUEST.into_response(),
        _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() -> Result<()> {
    let country = env::var("GEORS_DEFAULT_COUNTRY")
        .ok()
        .filter(|v| !v.is_empty());
    if let Some(code) = &country {
        anyhow::ensure!(
            geors::normalize_country_code(code).is_some(),
            "invalid GEORS_DEFAULT_COUNTRY"
        );
    }
    let inputs = Arc::new(Inputs {
        regol: "/regol".into(),
        pbf: "/osm/data.osm.pbf".into(),
        data: "/data".into(),
        country,
        engine: option_env!("GEORS_ENGINE_ID")
            .unwrap_or("development")
            .to_owned(),
    });
    let service = Arc::new(Service {
        current: ArcSwapOption::empty(),
        stale: AtomicBool::new(false),
        slots: Arc::new(Semaphore::new(8)),
    });
    let refresh = service.clone();
    geors::import::configure(&Default::default());
    tokio::spawn(async move {
        let mut delay = Duration::from_secs(30);
        loop {
            let generation = inputs.poll().await;
            let attempted = generation.as_ref().ok().cloned();
            let (s, input) = (refresh.clone(), inputs.clone());
            let result = tokio::task::spawn_blocking(move || s.refresh(&input, generation))
                .await
                .map_err(anyhow::Error::from)
                .and_then(|r| r);
            refresh.stale.store(result.is_err(), Ordering::Release);
            if let Err(e) = &result {
                eprintln!("Cannot refresh geors: {e:#}");
            }
            delay = inputs
                .wait_for_poll(delay, attempted, result.is_err())
                .await;
        }
    });
    let app = Router::new()
        .route("/status", get(status))
        .route("/lookup", get(handle))
        .route("/nearby", get(handle))
        .route("/search", get(handle))
        .route("/reverse", get(handle))
        .with_state(service);
    axum::serve(tokio::net::TcpListener::bind("0.0.0.0:2322").await?, app).await?;
    Ok(())
}
