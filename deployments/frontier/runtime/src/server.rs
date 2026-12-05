use crate::{
    cert::CertificateAuthority,
    filter::{TitleFilter, is_match_title, is_match_type},
    rewind::Rewind,
    state::State,
    traffic::{Traffic, extract_mime},
    utils::*,
};

use anyhow::{Context as _, Result, anyhow};
use bytes::Bytes;
use futures_util::{Sink, SinkExt, Stream, StreamExt, TryStreamExt, stream};
use http::{
    HeaderValue,
    header::{
        CACHE_CONTROL, CONNECTION, CONTENT_DISPOSITION, CONTENT_ENCODING, CONTENT_LENGTH,
        CONTENT_TYPE, PROXY_AUTHORIZATION,
    },
    uri::{Authority, Scheme},
};
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::BoxBody};
use hyper::{
    Method, StatusCode, Uri,
    body::{Body, Frame, Incoming},
    header::HOST,
    service::service_fn,
    upgrade::Upgraded,
};
use hyper_rustls::HttpsConnectorBuilder;
use hyper_tungstenite::WebSocketStream;
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo},
};
use pin_project_lite::pin_project;
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::File,
    io::Write,
    path::PathBuf,
    pin::Pin,
    process,
    sync::{Arc, Mutex},
    task::{Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite},
    net::{TcpListener, TcpStream},
    sync::{mpsc, oneshot},
};
use tokio_graceful::Shutdown;
use tokio_rustls::TlsAcceptor;
use tokio_stream::wrappers::BroadcastStream;
use tokio_tungstenite::tungstenite;

pub const CERT_PREFIX: &str = "http://proxyfor.local/";
pub const WEB_PREFIX: &str = "/__proxyfor__";
const WEB_INDEX: &str = include_str!("../assets/index.html");
const CERT_INDEX: &str = include_str!("../assets/install-certificate.html");

include!(concat!(env!("OUT_DIR"), "/dashboard_assets.rs"));

type Request = hyper::Request<Incoming>;
type Response = hyper::Response<BoxBody<Bytes, anyhow::Error>>;
type TrafficDoneSender = mpsc::UnboundedSender<(usize, u64)>;

#[derive(Clone, Copy, Debug)]
struct DirectTls;

pub struct ServerBuilder {
    ca: CertificateAuthority,
    reverse_proxy_url: Option<String>,
    title_filters: Vec<TitleFilter>,
    mime_filters: Vec<String>,
    web: bool,
    dashboard_dir: Option<PathBuf>,
    print_mode: PrintMode,
    commerce: Option<Arc<crate::commerce::Commerce>>,
}

impl ServerBuilder {
    pub fn new(ca: CertificateAuthority) -> Self {
        Self {
            ca,
            commerce: None,
            reverse_proxy_url: None,
            title_filters: vec![],
            mime_filters: vec![],
            web: false,
            dashboard_dir: None,
            print_mode: PrintMode::Markdown,
        }
    }

    pub fn dashboard_dir(mut self, dashboard_dir: Option<PathBuf>) -> Self {
        self.dashboard_dir = dashboard_dir;
        self
    }

    pub fn reverse_proxy_url(mut self, reverse_proxy_url: Option<String>) -> Self {
        self.reverse_proxy_url = reverse_proxy_url;
        self
    }

    pub fn title_filters(mut self, filters: Vec<TitleFilter>) -> Self {
        self.title_filters = filters;
        self
    }
    pub fn mime_filters(mut self, mime_filters: Vec<String>) -> Self {
        self.mime_filters = mime_filters;
        self
    }

    pub fn web(mut self, web: bool) -> Self {
        self.web = web;
        self
    }

    pub fn print_mode(mut self, print_mode: PrintMode) -> Self {
        self.print_mode = print_mode;
        self
    }

    pub fn commerce(mut self, commerce: Arc<crate::commerce::Commerce>) -> Self {
        self.commerce = Some(commerce);
        self
    }

    pub fn build(self) -> Arc<Server> {
        let temp_dir = std::env::temp_dir().join(format!("proxyfor-{}", process::id()));
        info!(
            "reverse_proxy_url={:?}, title_filters={:?}, mime_filters={:?}, web={}, temp_dir={}",
            self.reverse_proxy_url,
            self.title_filters,
            self.mime_filters,
            self.web,
            temp_dir.display(),
        );
        let mcp=self.commerce.as_ref().map(|commerce| {
            let commerce=commerce.clone();
            rmcp::transport::streamable_http_server::StreamableHttpService::new(
                move || Ok(crate::mcp_gateway::handler::CommerceGateway::new(commerce.clone())),
                rmcp::transport::streamable_http_server::session::local::LocalSessionManager::default().into(),
                rmcp::transport::streamable_http_server::StreamableHttpServerConfig::default().with_legacy_session_mode(false),
            )
        });
        let state = Arc::new(State::new(self.print_mode));
        if let Some(commerce) = &self.commerce {
            let _ = state.commerce.set(commerce.clone());
        }
        let wc_session_totals = Arc::new(Mutex::new(HashMap::new()));
        Arc::new(Server {
            mcp,
            commerce: self.commerce.clone(),
            ca: self.ca,
            reverse_proxy_url: self.reverse_proxy_url,
            title_filters: self.title_filters,
            mime_filters: self.mime_filters,
            web: self.web,
            dashboard_dir: self.dashboard_dir,
            state,
            wc_session_totals,
            temp_dir,
        })
    }
}

fn extract_wc_session_token(header_val: &str) -> Option<String> {
    for part in header_val.split(';') {
        let trimmed = part.trim();
        if let Some((name, val)) = trimmed.split_once('=')
            && name.trim().starts_with("wp_woocommerce_session_")
        {
            let token = val.trim();
            if !token.is_empty() {
                return Some(token.to_owned());
            }
        }
    }
    None
}

async fn observe_wc_cart_total(traffic: &Traffic, cache: &Mutex<HashMap<String, i64>>) {
    if !traffic.uri.contains("/wp-json/wc/store/v1/") {
        return;
    }
    let Ok(parsed) = url::Url::parse(&traffic.uri) else {
        return;
    };
    let Some(host) = parsed.host_str() else {
        return;
    };
    let mut session_token = None;
    if let Some(res_headers) = &traffic.res_headers {
        for h in &res_headers.items {
            if h.name.eq_ignore_ascii_case("set-cookie")
                && let Some(tok) = extract_wc_session_token(&h.value)
            {
                session_token = Some(tok);
                break;
            }
        }
    }
    if session_token.is_none()
        && let Some(req_headers) = &traffic.req_headers
    {
        for h in &req_headers.items {
            if h.name.eq_ignore_ascii_case("cookie")
                && let Some(tok) = extract_wc_session_token(&h.value)
            {
                session_token = Some(tok);
                break;
            }
        }
    }
    let Some(tok) = session_token else {
        return;
    };
    let (_, Some(res_body)) = traffic.bodies(false).await else {
        return;
    };
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&res_body.value) else {
        return;
    };
    let total_raw = json.get("totals").and_then(|t| t.get("total_price"));
    let total_cents = match total_raw {
        Some(serde_json::Value::String(s)) => s.parse::<i64>().ok(),
        Some(serde_json::Value::Number(n)) => n.as_i64(),
        _ => None,
    };
    if let Some(cents) = total_cents.filter(|&c| c > 0)
        && let Ok(mut guard) = cache.lock()
    {
        if guard.len() >= 4096 {
            guard.clear();
        }
        guard.insert(format!("{host}::{tok}"), cents);
    }
}

pub struct Server {
    mcp: Option<
        rmcp::transport::streamable_http_server::StreamableHttpService<
            crate::mcp_gateway::handler::CommerceGateway,
            rmcp::transport::streamable_http_server::session::local::LocalSessionManager,
        >,
    >,
    commerce: Option<Arc<crate::commerce::Commerce>>,
    ca: CertificateAuthority,
    reverse_proxy_url: Option<String>,
    title_filters: Vec<TitleFilter>,
    mime_filters: Vec<String>,
    web: bool,
    dashboard_dir: Option<PathBuf>,
    state: Arc<State>,
    wc_session_totals: Arc<Mutex<HashMap<String, i64>>>,
    temp_dir: PathBuf,
}

impl Server {
    pub async fn run(self: Arc<Self>, listener: TcpListener) -> Result<oneshot::Sender<()>> {
        info!("Starting HTTP(S) proxy server");
        if let Some(commerce) = &self.commerce
            && let Ok(local_addr) = listener.local_addr()
        {
            commerce.set_listener_info(local_addr, self.ca.ca_cert_pem());
        }
        std::fs::create_dir_all(&self.temp_dir)
            .with_context(|| format!("Failed to create temp dir '{}'", self.temp_dir.display()))?;
        let (stop_tx, stop_rx) = oneshot::channel();
        let (traffic_done_tx, mut traffic_done_rx) = mpsc::unbounded_channel();
        let server_cloned = self.clone();
        tokio::spawn(async move {
            let shutdown = Shutdown::new(async { stop_rx.await.unwrap_or_default() });
            let guard = shutdown.guard_weak();

            loop {
                tokio::select! {
                    res = listener.accept() => {
                        let Ok((cnx, peer)) = res else {
                            continue;
                        };

                        let traffic_done_tx = traffic_done_tx.clone();
                        let server_cloned = server_cloned.clone();
                        shutdown.spawn_task(async move {
                            if let Err(error)=server_cloned.serve_socket(cnx,peer,traffic_done_tx).await {warn!("Connection failed: {error:#}");}
                        });
                    }
                    _ = guard.cancelled() => {
                        break;
                    }
                }
            }
        });
        let cache_for_done = self.wc_session_totals.clone();
        tokio::spawn(async move {
            while let Some((gid, raw_size)) = traffic_done_rx.recv().await {
                let state = self.state.clone();
                let cache = cache_for_done.clone();
                tokio::spawn(async move {
                    if let Some(traffic) = state.done_traffic(gid, raw_size).await {
                        observe_wc_cart_total(&traffic, &cache).await;
                    }
                });
            }
        });
        Ok(stop_tx)
    }

    async fn serve_socket(
        self: Arc<Self>,
        mut socket: TcpStream,
        peer: std::net::SocketAddr,
        tx: TrafficDoneSender,
    ) -> Result<()> {
        let connection = crate::fingerprint::passive::ConnectionEvidence {
            connection_id: crate::commerce::db::id(),
        };
        let mut first = [0u8; 1];
        let count =
            tokio::time::timeout(std::time::Duration::from_secs(5), socket.peek(&mut first))
                .await??;
        if count == 0 {
            return Ok(());
        }
        if first[0] == 22 {
            let raw = crate::fingerprint::client_hello::capture(&mut socket).await;
            if let Some(c) = &self.commerce {
                crate::fingerprint::passive::record_hello(&c.db, &connection.connection_id, &raw)?;
            }
            let host = crate::fingerprint::client_hello::parse(&raw)
                .ok()
                .and_then(|h| h.sni)
                .unwrap_or_else(|| "localhost".into());
            let authority: Authority = host.parse()?;
            let config = self.ca.gen_server_config(&authority).await?;
            let stream = TlsAcceptor::from(config)
                .accept(Rewind::new_buffered(socket, Bytes::from(raw)))
                .await?;
            if let Some(c) = &self.commerce {
                crate::fingerprint::passive::record_tls(&c.db, &connection.connection_id, &stream)?;
            }
            self.serve_observed(stream, peer, connection, true, tx)
                .await
        } else {
            self.serve_observed(socket, peer, connection, false, tx)
                .await
        }
    }
    async fn serve_observed<I>(
        self: Arc<Self>,
        mut stream: I,
        peer: std::net::SocketAddr,
        connection: crate::fingerprint::passive::ConnectionEvidence,
        is_tls: bool,
        tx: TrafficDoneSender,
    ) -> Result<()>
    where
        I: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let prefix = crate::fingerprint::passive::http_prefix(&mut stream).await;
        if let Some(c) = &self.commerce {
            crate::fingerprint::passive::record_header_order(
                &c.db,
                &connection.connection_id,
                &prefix,
            )?;
        }
        let service = service_fn(move |mut req: Request| {
            req.extensions_mut()
                .insert(crate::commerce::http::PeerAddress(peer));
            req.extensions_mut().insert(connection.clone());
            if is_tls {
                req.extensions_mut().insert(DirectTls);
            }
            self.clone().handle(req, tx.clone())
        });
        hyper_util::server::conn::auto::Builder::new(TokioExecutor::new())
            .serve_connection_with_upgrades(
                TokioIo::new(Rewind::new_buffered(stream, Bytes::from(prefix))),
                service,
            )
            .await
            .map_err(|e| anyhow!(e))?;
        Ok(())
    }

    pub fn state(&self) -> Arc<State> {
        self.state.clone()
    }

    async fn handle(
        self: Arc<Self>,
        req: Request,
        traffic_done_tx: TrafficDoneSender,
    ) -> Result<Response, hyper::Error> {
        if req.uri().authority().is_none() && req.uri().path() == "/mcp" {
            let req_version = req.version();
            let scheme = if req.uri().scheme_str() == Some("https")
                || req.extensions().get::<DirectTls>().is_some()
            {
                "https"
            } else {
                "http"
            };
            let host = req
                .headers()
                .get(HOST)
                .and_then(|v| v.to_str().ok())
                .filter(|s| !s.is_empty())
                .unwrap_or("localhost");
            let mcp_uri = format!("{scheme}://{host}{}", req.uri());

            let mut traffic = Traffic::new(&mcp_uri, req.method().as_str());
            traffic.check_match(is_match_title(
                &self.title_filters,
                &format!("{} {mcp_uri}", req.method()),
            ));
            let mut recorded_req_headers = req.headers().clone();
            if recorded_req_headers.contains_key("outrider-session-id") {
                recorded_req_headers.insert(
                    "outrider-session-id",
                    HeaderValue::from_static("[redacted]"),
                );
            }
            traffic.set_req_headers(&recorded_req_headers);
            traffic.set_start_time();

            let req_body_file = if traffic.valid {
                self.req_body_file(&mut traffic).ok()
            } else {
                None
            };
            let wrapped_req = req.map(|b| BodyWrapper::new(b, req_body_file, None));

            let mcp_res: Response = match &self.mcp {
                Some(service) => {
                    let response = service.handle(wrapped_req).await;
                    let (parts, body) = response.into_parts();
                    Response::from_parts(parts, body.map_err(|never| match never {}).boxed())
                }
                None => crate::commerce::http::json_response(
                    503,
                    serde_json::json!({"error":"MCP gateway is not configured"}),
                ),
            };

            if let Some(req_path) = &traffic.req_body_file {
                redact_mcp_req_body_file(req_path);
            }

            let res_status = mcp_res.status();
            let res_headers = mcp_res.headers().clone();
            let content_type = res_headers
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            traffic.check_match(is_match_type(&self.mime_filters, content_type));
            let encoding = res_headers
                .get(CONTENT_ENCODING)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();

            traffic
                .set_res_status(res_status)
                .set_http_version(&req_version)
                .set_res_headers(&res_headers);

            let res_body_file = if traffic.valid {
                self.res_body_file(&mut traffic, encoding).ok()
            } else {
                None
            };

            let (parts, body) = mcp_res.into_parts();
            let wrapped_res_body =
                BodyWrapper::new(body, res_body_file, Some((traffic.gid, traffic_done_tx)));
            let final_res = Response::from_parts(parts, BoxBody::new(wrapped_res_body));
            let mcp_traffic_id = traffic.gid as i64;
            let mcp_ua = traffic
                .req_headers
                .as_ref()
                .and_then(|h| {
                    h.items
                        .iter()
                        .find(|i| i.name.eq_ignore_ascii_case("user-agent"))
                        .map(|i| i.value.clone())
                })
                .unwrap_or_default();
            self.state.add_traffic(traffic).await;
            if let Some(commerce) = &self.commerce {
                let ctx = crate::commerce::ips::InspectContext {
                    source: "proxy".to_owned(),
                    seller_id: String::new(),
                    protocol: "MCP".to_owned(),
                    method: "POST".to_owned(),
                    host: "mcp-gateway".to_owned(),
                    path: "/mcp".to_owned(),
                    user_agent: mcp_ua,
                    explicit_agent: None,
                    tls_ja4: None,
                    price_cents: None,
                    pass_token: None,
                    status_code: Some(i64::from(res_status.as_u16())),
                    latency_ms: None,
                    traffic_id: Some(mcp_traffic_id),
                    request_headers: serde_json::json!({}),
                    payload: serde_json::json!({}),
                };
                let _ = crate::commerce::ips::evaluate_and_record(commerce, &ctx);
            }
            return Ok(final_res);
        }
        if req.uri().authority().is_none()
            && req.uri().path().starts_with("/__proxyfor__/sdk")
        {
            if let (Some(c), Some(conn)) = (
                &self.commerce,
                req.extensions()
                    .get::<crate::fingerprint::passive::ConnectionEvidence>(),
            ) {
                let _ = crate::fingerprint::passive::clear_unclaimed_connection(
                    &c.db,
                    &conn.connection_id,
                );
            }
            return Ok(match &self.commerce {
                Some(commerce) => crate::commerce::http::route_sdk(commerce.clone(), req).await,
                None => crate::commerce::http::json_response(
                    503,
                    serde_json::json!({"error":"Commerce is not configured"}),
                ),
            });
        }
        if req.uri().authority().is_none()
            && req.uri().path().starts_with("/__proxyfor__/commerce/")
        {
            if let (Some(c), Some(conn)) = (
                &self.commerce,
                req.extensions()
                    .get::<crate::fingerprint::passive::ConnectionEvidence>(),
            ) {
                let _ = crate::fingerprint::passive::clear_unclaimed_connection(
                    &c.db,
                    &conn.connection_id,
                );
            }
            return Ok(match &self.commerce {
                Some(commerce) => crate::commerce::http::route(commerce.clone(), req).await,
                None => crate::commerce::http::json_response(
                    503,
                    serde_json::json!({"error":"Commerce is not configured"}),
                ),
            });
        }
        let req_uri = req.uri().to_string();
        let method = req.method().clone();

        let uri = if !req_uri.starts_with('/') || req_uri.starts_with(WEB_PREFIX) {
            req_uri.clone()
        } else if let Some(base_url) = &self.reverse_proxy_url {
            format!("{base_url}{req_uri}")
        } else {
            let mut res = Response::default();
            *res.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
            set_res_body(&mut res, "No reserver proxy url");
            return Ok(res);
        };

        let path = match uri.split_once('?') {
            Some((v, _)) => v,
            None => uri.as_str(),
        };

        if let Some(path) = path.strip_prefix(CERT_PREFIX) {
            let mut res = Response::default();
            if let Err(err) = self.handle_cert_index(&mut res, path).await {
                *res.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
                set_res_body(&mut res, err);
            };
            return Ok(res);
        } else if let Some(path) = path.strip_prefix(WEB_PREFIX) {
            if let (Some(c), Some(conn)) = (
                &self.commerce,
                req.extensions()
                    .get::<crate::fingerprint::passive::ConnectionEvidence>(),
            ) {
                let _ = crate::fingerprint::passive::clear_unclaimed_connection(
                    &c.db,
                    &conn.connection_id,
                );
            }
            let mut res = Response::default();
            if !path.is_empty() && !path.starts_with('/') {
                *res.status_mut() = StatusCode::NOT_FOUND;
                return Ok(res);
            }
            if !self.web {
                *res.status_mut() = StatusCode::BAD_REQUEST;
                set_res_body(
                    &mut res,
                    "The web interface is disabled. To enable it, run the command with the `--web` flag.",
                );
                return Ok(res);
            }
            if method != Method::GET && method != Method::HEAD {
                *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
                return Ok(res);
            }
            let is_head = method == Method::HEAD;
            set_cors_header(&mut res);
            let ret = if path == "/subscribe/traffics" {
                if is_head {
                    *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
                    return Ok(res);
                }
                self.handle_subscribe_traffics(&mut res).await
            } else if let Some(id) = path.strip_prefix("/subscribe/websocket/") {
                if is_head {
                    *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
                    return Ok(res);
                }
                self.handle_subscribe_websocket(&mut res, id).await
            } else if path == "/traffics" {
                if is_head {
                    *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
                    return Ok(res);
                }
                let query = req.uri().query().unwrap_or_default();
                self.handle_list_traffics(&mut res, query).await
            } else if let Some(id) = path
                .strip_prefix("/traffic/")
                .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            {
                if is_head {
                    *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
                    return Ok(res);
                }
                let query = req.uri().query().unwrap_or_default();
                self.handle_get_traffic(&mut res, id, query).await
            } else if let Some(cert_path) = path.strip_prefix("/certificate/") {
                if is_head {
                    *res.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
                    return Ok(res);
                }
                self.handle_cert_index(&mut res, cert_path).await
            } else {
                self.handle_dashboard_route(&mut res, path, is_head).await
            };
            if let Err(err) = ret {
                *res.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
                set_res_body(&mut res, err);
            }
            return Ok(res);
        }

        let mut traffic = Traffic::new(&uri, method.as_str());

        traffic.check_match(is_match_title(
            &self.title_filters,
            &format!("{method} {uri}"),
        ));

        if method == Method::CONNECT {
            traffic.check_match(!self.title_filters.is_empty() || !self.mime_filters.is_empty());
            return self.handle_connect(req, traffic, traffic_done_tx);
        }

        traffic.set_req_headers(req.headers());

        if hyper_tungstenite::is_upgrade_request(&req) {
            let uri: Uri = uri.parse().expect("Invalid uri");
            return self
                .handle_upgrade_websocket(req, uri, traffic, traffic_done_tx.clone())
                .await;
        }

        // Real-time Network IPS pre-upstream inspection (Shape 1: VPC/Network Proxy)
        let ips_started = std::time::Instant::now();
        let parsed_url = url::Url::parse(&uri).ok();
        let ips_host = parsed_url
            .as_ref()
            .and_then(|u| u.host_str().map(str::to_owned))
            .or_else(|| {
                req.headers()
                    .get(HOST)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned)
            })
            .unwrap_or_default();
        let ips_path = parsed_url
            .as_ref()
            .map(|u| match u.query() {
                Some(q) => format!("{}?{q}", u.path()),
                None => u.path().to_owned(),
            })
            .unwrap_or_else(|| path.to_owned());
        let ips_protocol = if uri.starts_with("https://") {
            "HTTPS"
        } else {
            "HTTP"
        };
        let ips_ua = req
            .headers()
            .get(http::header::USER_AGENT)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        let ips_pass_token = req
            .headers()
            .get("x-silvector-pass")
            .or_else(|| req.headers().get("x-outrider-pass"))
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let mut ips_headers_map = serde_json::Map::new();
        for (k, v) in req.headers().iter() {
            if let Ok(val) = v.to_str() {
                let redacted = if k.as_str().eq_ignore_ascii_case("authorization")
                    || k.as_str().eq_ignore_ascii_case("cookie")
                {
                    "[redacted]".to_owned()
                } else {
                    val.to_owned()
                };
                ips_headers_map.insert(k.as_str().to_owned(), serde_json::Value::String(redacted));
            }
        }
        let ips_ja4 = self.commerce.as_ref().and_then(|c| {
            req.extensions()
                .get::<crate::fingerprint::passive::ConnectionEvidence>()
                .and_then(|conn| crate::commerce::ips::lookup_connection_ja4(c, &conn.connection_id))
        });

        let mut ips_price_cents = parsed_url
            .as_ref()
            .and_then(|u| {
                u.query_pairs().find_map(|(k, v)| {
                    if k == "offer_cents" || k == "price_cents" {
                        v.parse::<i64>().ok().filter(|&n| n > 0)
                    } else {
                        None
                    }
                })
            })
            .or_else(|| {
                req.headers()
                    .get("x-silvector-price-cents")
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.trim().parse::<i64>().ok())
                    .filter(|&n| n >= 0)
            });

        let should_buffer_json = self.commerce.is_some()
            && matches!(method, Method::POST | Method::PUT)
            && req
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|ct| ct.trim().to_ascii_lowercase().starts_with("application/json"));

        let (req_parts, incoming_body) = req.into_parts();
        let mut ips_payload = serde_json::json!({});
        enum ReqBodySource {
            Buffered(Bytes),
            Streaming(Incoming),
        }
        let req_body_source = if should_buffer_json {
            let collected = match Limited::new(incoming_body, 65536).collect().await {
                Ok(c) => c.to_bytes(),
                Err(_) => {
                    let body_json = serde_json::json!({
                        "error": "JSON request body exceeds 65536 byte inspection limit",
                    });
                    let too_large =
                        crate::commerce::http::json_response(413, body_json);
                    traffic.set_start_time();
                    traffic
                        .set_res_status(StatusCode::PAYLOAD_TOO_LARGE)
                        .set_res_headers(too_large.headers());
                    traffic.end_time = Some(time::OffsetDateTime::now_utc());
                    self.state.add_traffic(traffic).await;
                    return Ok(too_large);
                }
            };
            if traffic.valid
                && let Ok(mut file) = self.req_body_file(&mut traffic)
            {
                let _ = file.write_all(&collected);
            }
            if let Ok(json_val) = serde_json::from_slice::<serde_json::Value>(&collected) {
                if ips_price_cents.is_none() {
                    ips_price_cents = extract_json_price_cents(&json_val);
                }
                ips_payload = json_val;
            }
            ReqBodySource::Buffered(collected)
        } else {
            ReqBodySource::Streaming(incoming_body)
        };

        if ips_price_cents.is_none() {
            ips_price_cents = req_parts
                .headers
                .get(http::header::COOKIE)
                .and_then(|v| v.to_str().ok())
                .and_then(extract_wc_session_token)
                .and_then(|tok| {
                    let guard = self.wc_session_totals.lock().ok()?;
                    guard.get(&format!("{ips_host}::{tok}")).copied()
                });
        }

        let mut ips_ctx_and_decision = if let Some(commerce) = &self.commerce {
            let ctx = crate::commerce::ips::InspectContext {
                source: "proxy".to_owned(),
                seller_id: String::new(),
                protocol: ips_protocol.to_owned(),
                method: method.as_str().to_owned(),
                host: ips_host.clone(),
                path: ips_path.clone(),
                user_agent: ips_ua.clone(),
                explicit_agent: None,
                tls_ja4: ips_ja4.clone(),
                price_cents: ips_price_cents,
                pass_token: ips_pass_token.clone(),
                status_code: None,
                latency_ms: None,
                traffic_id: Some(traffic.gid as i64),
                request_headers: serde_json::Value::Object(ips_headers_map),
                payload: ips_payload,
            };
            match crate::commerce::ips::evaluate_only(commerce, &ctx) {
                Ok(decision) => Some((ctx, decision)),
                Err(_) => None,
            }
        } else {
            None
        };

        if let (Some(commerce), Some((ctx, decision))) =
            (&self.commerce, ips_ctx_and_decision.as_mut())
            && !decision.allow
        {
            let block_status = if decision.verdict == "PASS_REQUIRED" {
                StatusCode::PAYMENT_REQUIRED
            } else {
                StatusCode::FORBIDDEN
            };
            ctx.status_code = Some(i64::from(block_status.as_u16()));
            ctx.latency_ms = Some(ips_started.elapsed().as_millis() as i64);
            let _ = crate::commerce::ips::record_event(commerce, ctx, decision);

            let body_json = serde_json::json!({
                "error": decision.reason,
                "verdict": decision.verdict,
                "rule_id": decision.matched_rule_id,
                "rule_name": decision.matched_rule_name,
                "agent_family": decision.agent_family,
            });
            let mut blocked_res =
                crate::commerce::http::json_response(block_status.as_u16(), body_json);
            if let Ok(hv) = HeaderValue::from_str(&decision.verdict) {
                blocked_res.headers_mut().insert("x-silvector-ips", hv);
            }
            traffic.set_start_time();
            traffic
                .set_res_status(block_status)
                .set_res_headers(blocked_res.headers());
            traffic.end_time = Some(time::OffsetDateTime::now_utc());
            self.state.add_traffic(traffic).await;
            return Ok(blocked_res);
        }

        let mut builder = hyper::Request::builder().uri(&uri).method(method.clone());

        for (key, value) in req_parts.headers.iter() {
            if matches!(key, &HOST | &CONNECTION | &PROXY_AUTHORIZATION) {
                continue;
            }
            builder = builder.header(key.clone(), value.clone());
        }

        let req_body: BoxBody<Bytes, hyper::Error> = match req_body_source {
            ReqBodySource::Buffered(bytes) => Full::new(bytes).map_err(|never| match never {}).boxed(),
            ReqBodySource::Streaming(incoming) => {
                let req_body_file = if traffic.valid {
                    match self.req_body_file(&mut traffic) {
                        Ok(v) => Some(v),
                        Err(err) => {
                            return self
                                .internal_server_error(err, traffic, traffic_done_tx)
                                .await;
                        }
                    }
                } else {
                    None
                };
                BodyWrapper::new(incoming, req_body_file, None).boxed()
            }
        };

        let proxy_req = match builder.body(req_body) {
            Ok(v) => v,
            Err(err) => {
                return self
                    .internal_server_error(err, traffic, traffic_done_tx)
                    .await;
            }
        };

        traffic.set_start_time();
        let builder = Client::builder(TokioExecutor::new());
        let proxy_res = if uri.starts_with("https://") {
            builder
                .build(
                    HttpsConnectorBuilder::new()
                        .with_webpki_roots()
                        .https_only()
                        .enable_all_versions()
                        .build(),
                )
                .request(proxy_req)
                .await
        } else {
            builder.build(HttpConnector::new()).request(proxy_req).await
        };

        let proxy_res = match proxy_res {
            Ok(v) => v,
            Err(err) => {
                return self
                    .internal_server_error(err, traffic, traffic_done_tx)
                    .await;
            }
        };

        let upstream_status = proxy_res.status().as_u16();
        let mut final_res = self
            .process_proxy_res(proxy_res, traffic, traffic_done_tx)
            .await?;

        if let (Some(commerce), Some((mut ctx, decision))) =
            (&self.commerce, ips_ctx_and_decision)
        {
            ctx.status_code = Some(i64::from(upstream_status));
            ctx.latency_ms = Some(ips_started.elapsed().as_millis() as i64);
            let _ = crate::commerce::ips::record_event(commerce, &ctx, &decision);
            if let Ok(hv) = HeaderValue::from_str(&decision.verdict) {
                final_res.headers_mut().insert("x-silvector-ips", hv);
            }
        }

        Ok(final_res)
    }

    async fn handle_cert_index(&self, res: &mut Response, path: &str) -> Result<()> {
        if path.is_empty() {
            set_res_body(res, CERT_INDEX);
            res.headers_mut().insert(
                CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=UTF-8"),
            );
        } else if path == "proxyfor-ca-cert.cer" || path == "proxyfor-ca-cert.pem" {
            let body = self.ca.ca_cert_pem();
            set_res_body(res, body);
            res.headers_mut().insert(
                CONTENT_TYPE,
                HeaderValue::from_static("application/x-x509-ca-cert"),
            );
            res.headers_mut().insert(
                CONTENT_DISPOSITION,
                HeaderValue::from_str(&format!(r#"attachment; filename="{path}""#))?,
            );
        } else {
            *res.status_mut() = StatusCode::NOT_FOUND;
        }
        Ok(())
    }

    async fn handle_web_index(&self, res: &mut Response, is_head: bool) -> Result<()> {
        write_asset_response(
            res,
            Bytes::from_static(WEB_INDEX.as_bytes()),
            "text/html; charset=UTF-8",
            false,
            is_head,
        )
    }

    async fn handle_dashboard_route(
        &self,
        res: &mut Response,
        path: &str,
        is_head: bool,
    ) -> Result<()> {
        let active_dir = self.dashboard_dir.clone().or_else(|| {
            std::env::var_os("OUTRIDER_DASHBOARD_DIR")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        });
        if let Some(dir) = active_dir {
            if let Some(decoded) = percent_decode_path(path)
                && !has_path_traversal(&decoded)
            {
                for cand in dashboard_candidates(&decoded) {
                    if let Some((bytes, mime)) = read_dir_asset(&dir, &cand).await {
                        return write_asset_response(
                            res,
                            Bytes::from(bytes),
                            mime,
                            cand.starts_with("/_next/static/"),
                            is_head,
                        );
                    }
                }
            }
            *res.status_mut() = StatusCode::NOT_FOUND;
            for fallback in ["/404.html", "/404/index.html"] {
                if let Some((bytes, mime)) = read_dir_asset(&dir, fallback).await {
                    return write_asset_response(res, Bytes::from(bytes), mime, false, is_head);
                }
            }
            return Ok(());
        }
        if !DASHBOARD_ASSETS.is_empty() {
            if let Some(decoded) = percent_decode_path(path)
                && !has_path_traversal(&decoded)
            {
                for cand in dashboard_candidates(&decoded) {
                    if let Some((mime, bytes)) = lookup_compiled_asset(&cand) {
                        return write_asset_response(
                            res,
                            Bytes::from_static(bytes),
                            mime,
                            cand.starts_with("/_next/static/"),
                            is_head,
                        );
                    }
                }
            }
            *res.status_mut() = StatusCode::NOT_FOUND;
            for fallback in ["/404.html", "/404/index.html"] {
                if let Some((mime, bytes)) = lookup_compiled_asset(fallback) {
                    return write_asset_response(
                        res,
                        Bytes::from_static(bytes),
                        mime,
                        false,
                        is_head,
                    );
                }
            }
            return Ok(());
        }
        if path.is_empty() || path == "/" {
            self.handle_web_index(res, is_head).await
        } else if path == "/inspector" || path == "/inspector/" {
            *res.status_mut() = StatusCode::NOT_FOUND;
            set_res_body(
                res,
                "The MCP Inspector is part of the dashboard, which this build does not include. \
                 Run `npm --prefix dashboard ci && npm --prefix dashboard run build`, then rebuild Outrider \
                 or set OUTRIDER_DASHBOARD_DIR=dashboard/out.",
            );
            Ok(())
        } else {
            *res.status_mut() = StatusCode::NOT_FOUND;
            Ok(())
        }
    }

    async fn handle_subscribe_traffics(&self, res: &mut Response) -> Result<()> {
        let (init_data, receiver) = (
            self.state.list_heads().await,
            self.state.subscribe_traffics(),
        );
        let stream = BroadcastStream::new(receiver);
        let stream = stream
            .map_ok(|head| ndjson_frame(&head))
            .map_err(|err| anyhow!("{err}"));
        let body = if init_data.is_empty() {
            BodyExt::boxed(StreamBody::new(stream))
        } else {
            let init_stream =
                stream::iter(init_data.into_iter().map(|head| Ok(ndjson_frame(&head))));
            let combined_stream = init_stream.chain(stream);
            BodyExt::boxed(StreamBody::new(combined_stream))
        };
        *res.body_mut() = body;
        res.headers_mut().insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/x-ndjson; charset=UTF-8"),
        );
        res.headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        Ok(())
    }

    async fn handle_list_traffics(&self, res: &mut Response, format: &str) -> Result<()> {
        let (data, content_type) = self.state.export_all_traffics(format).await?;
        set_res_body(res, data);
        res.headers_mut()
            .insert(CONTENT_TYPE, HeaderValue::from_str(content_type)?);
        res.headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        Ok(())
    }

    async fn handle_get_traffic(&self, res: &mut Response, id: &str, format: &str) -> Result<()> {
        let Ok(id) = id.parse() else {
            *res.status_mut() = StatusCode::BAD_REQUEST;
            set_res_body(res, "Invalid id");
            return Ok(());
        };
        let (data, content_type) = self.state.export_traffic(id, format).await?;
        set_res_body(res, data);
        res.headers_mut()
            .insert(CONTENT_TYPE, HeaderValue::from_str(content_type)?);
        res.headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        Ok(())
    }

    async fn handle_subscribe_websocket(&self, res: &mut Response, id: &str) -> Result<()> {
        let Ok(id) = id.parse() else {
            *res.status_mut() = StatusCode::BAD_REQUEST;
            set_res_body(res, "Invalid id");
            return Ok(());
        };

        let Some((messages, receiver)) = self.state.subscribe_websocket(id).await else {
            *res.status_mut() = StatusCode::NOT_FOUND;
            set_res_body(res, "Not found websocket");
            return Ok(());
        };

        let stream = BroadcastStream::new(receiver);
        let stream = stream.filter_map(move |v| async move {
            match v {
                Ok((id_, message)) => {
                    if id_ != id {
                        None
                    } else {
                        Some(Ok(ndjson_frame(&message)))
                    }
                }
                Err(err) => Some(Err(anyhow!("{err}"))),
            }
        });

        let body = if messages.is_empty() {
            BodyExt::boxed(StreamBody::new(stream))
        } else {
            let init_stream = stream::iter(
                messages
                    .into_iter()
                    .map(|message| Ok(ndjson_frame(&message))),
            );
            let combined_stream = init_stream.chain(stream);
            BodyExt::boxed(StreamBody::new(combined_stream))
        };
        *res.body_mut() = body;
        res.headers_mut().insert(
            CONTENT_TYPE,
            HeaderValue::from_static("application/x-ndjson; charset=UTF-8"),
        );
        res.headers_mut()
            .insert(CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        Ok(())
    }

    async fn handle_upgrade_websocket(
        self: Arc<Self>,
        req: Request,
        uri: Uri,
        mut traffic: Traffic,
        traffic_done_tx: TrafficDoneSender,
    ) -> Result<Response, hyper::Error> {
        let mut req = {
            let (mut parts, _) = req.into_parts();

            parts.uri = {
                let mut parts = uri.into_parts();

                parts.scheme = if parts.scheme.unwrap_or(Scheme::HTTP) == Scheme::HTTP {
                    Some("ws".try_into().expect("Failed to convert scheme"))
                } else {
                    Some("wss".try_into().expect("Failed to convert scheme"))
                };

                match Uri::from_parts(parts) {
                    Ok(uri) => uri,
                    Err(err) => {
                        return self
                            .internal_server_error(
                                format!("Invalid uri, {err}"),
                                traffic,
                                traffic_done_tx,
                            )
                            .await;
                    }
                }
            };

            hyper::Request::from_parts(parts, ())
        };

        traffic.set_start_time();
        match hyper_tungstenite::upgrade(&mut req, None) {
            Ok((proxy_res, websocket)) => {
                let id = self.state.new_websocket().await;
                traffic.set_websocket_id(id);

                let server = self.clone();
                let fut = async move {
                    match websocket.await {
                        Ok(ws) => {
                            let server_cloned = server.clone();
                            if let Err(err) = server_cloned.handle_websocket(ws, req, id).await {
                                server
                                    .state
                                    .add_websocket_error(
                                        id,
                                        format!("Failed to handle WebSocket: {}", err),
                                    )
                                    .await;
                            }
                        }
                        Err(err) => {
                            server
                                .state
                                .add_websocket_error(
                                    id,
                                    format!("Failed to upgrade to WebSocket: {}", err),
                                )
                                .await;
                        }
                    }
                };

                tokio::spawn(fut);
                self.process_proxy_res(proxy_res, traffic, traffic_done_tx)
                    .await
            }
            Err(err) => {
                self.internal_server_error(
                    format!("Failed to upgrade to websocket, {err}"),
                    traffic,
                    traffic_done_tx,
                )
                .await
            }
        }
    }

    async fn handle_websocket(
        self: Arc<Self>,
        client_to_server_socket: WebSocketStream<TokioIo<Upgraded>>,
        req: hyper::Request<()>,
        id: usize,
    ) -> Result<()> {
        let (server_to_client_socket, _) = tokio_tungstenite::connect_async(req).await?;

        let (to_client_sink, from_client_stream) = client_to_server_socket.split();
        let (to_server_sink, from_server_stream) = server_to_client_socket.split();

        let server = self.clone();
        tokio::spawn(async move {
            server
                .handle_websocket_message(from_client_stream, to_server_sink, id, false)
                .await
        });

        tokio::spawn(async move {
            self.handle_websocket_message(from_server_stream, to_client_sink, id, true)
                .await
        });

        Ok(())
    }

    async fn handle_websocket_message(
        &self,
        mut stream: impl Stream<Item = Result<tungstenite::Message, tungstenite::Error>>
        + Unpin
        + Send
        + 'static,
        mut sink: impl Sink<tungstenite::Message, Error = tungstenite::Error> + Unpin + Send + 'static,
        id: usize,
        server_to_client: bool,
    ) {
        while let Some(message) = stream.next().await {
            match message {
                Ok(message) => {
                    self.state
                        .add_websocket_message(id, &message, server_to_client)
                        .await;
                    if let Err(err) = sink.send(message).await
                        && !ignore_tungstenite_error(&err)
                    {
                        self.state
                            .add_websocket_error(id, format!("Websocket close error: {err}"))
                            .await
                    }
                }
                Err(err) => {
                    if ignore_tungstenite_error(&err) {
                        self.state
                            .add_websocket_error(id, "Closed".to_string())
                            .await;
                    } else {
                        self.state
                            .add_websocket_error(id, format!("Websocket message error: {err}"))
                            .await;
                    }
                    if let Err(err) = sink.send(tungstenite::Message::Close(None)).await
                        && !ignore_tungstenite_error(&err)
                    {
                        self.state
                            .add_websocket_error(id, format!("Websocket close error: {err}"))
                            .await
                    };

                    break;
                }
            }
        }
    }

    fn handle_connect(
        self: Arc<Self>,
        mut req: Request,
        mut traffic: Traffic,
        traffic_done_tx: TrafficDoneSender,
    ) -> Result<Response, hyper::Error> {
        let mut res = Response::default();
        let authority = match req.uri().authority().cloned() {
            Some(authority) => authority,
            None => {
                *res.status_mut() = StatusCode::BAD_REQUEST;
                return Ok(res);
            }
        };
        let peer = req
            .extensions()
            .get::<crate::commerce::http::PeerAddress>()
            .copied();
        let connection = req
            .extensions()
            .get::<crate::fingerprint::passive::ConnectionEvidence>()
            .cloned()
            .unwrap_or_else(|| crate::fingerprint::passive::ConnectionEvidence {
                connection_id: crate::commerce::db::id(),
            });
        let server = self.clone();
        let fut = async move {
            match hyper::upgrade::on(&mut req).await {
                Ok(upgraded) => {
                    let mut upgraded = TokioIo::new(upgraded);

                    let mut buffer = [0; 4];
                    let bytes_read = match upgraded.read_exact(&mut buffer).await {
                        Ok(bytes_read) => bytes_read,
                        Err(err) => {
                            traffic.add_error(format!(
                                "Failed to read from upgraded connection: {err}"
                            ));
                            return;
                        }
                    };

                    let mut upgraded = Rewind::new_buffered(
                        upgraded,
                        bytes::Bytes::copy_from_slice(buffer[..bytes_read].as_ref()),
                    );

                    if buffer == *b"GET " {
                        if let Err(err) = self
                            .serve_connect_stream(
                                upgraded,
                                Scheme::HTTP,
                                authority,
                                traffic_done_tx,
                                peer,
                                connection.clone(),
                            )
                            .await
                        {
                            traffic.add_error(format!("Websocket connect error: {err}"));
                        }
                    } else if buffer[..2] == *b"\x16\x03" {
                        let server_config = match self.ca.gen_server_config(&authority).await {
                            Ok(server_config) => server_config,
                            Err(err) => {
                                traffic.add_error(format!("Failed to build server config: {err}"));
                                return;
                            }
                        };

                        let raw = crate::fingerprint::client_hello::capture(&mut upgraded).await;
                        if let Some(c) = &self.commerce
                            && let Err(e) = crate::fingerprint::passive::record_hello(
                                &c.db,
                                &connection.connection_id,
                                &raw,
                            )
                        {
                            traffic.add_error(e.to_string());
                            return;
                        }
                        let upgraded = Rewind::new_buffered(upgraded, Bytes::from(raw));
                        let stream = match TlsAcceptor::from(server_config).accept(upgraded).await {
                            Ok(stream) => stream,
                            Err(err) => {
                                traffic.add_error(format!(
                                    "Failed to establish TLS Connection: {err}"
                                ));
                                return;
                            }
                        };

                        if let Some(c) = &self.commerce
                            && let Err(e) = crate::fingerprint::passive::record_tls(
                                &c.db,
                                &connection.connection_id,
                                &stream,
                            )
                        {
                            traffic.add_error(e.to_string());
                            return;
                        }
                        if let Err(err) = self
                            .serve_connect_stream(
                                stream,
                                Scheme::HTTPS,
                                authority,
                                traffic_done_tx,
                                peer,
                                connection,
                            )
                            .await
                            && !err
                                .to_string()
                                .starts_with("error shutting down connection")
                        {
                            traffic.add_error(format!("HTTPS connect error: {err}"));
                        }
                    } else {
                        traffic.add_error(format!(
                            "Unknown protocol, read '{:02X?}' from upgraded connection",
                            &buffer[..bytes_read]
                        ));

                        let mut server = match TcpStream::connect(authority.as_str()).await {
                            Ok(server) => server,
                            Err(err) => {
                                traffic
                                    .add_error(format!("Failed to connect to {authority}: {err}"));
                                return;
                            }
                        };

                        if let Err(err) =
                            tokio::io::copy_bidirectional(&mut upgraded, &mut server).await
                        {
                            traffic.add_error(format!(
                                "Failed to tunnel unknown protocol to {}: {}",
                                authority, err
                            ));
                        }
                    }
                }
                Err(err) => {
                    traffic.add_error(format!("Upgrade error: {err}"));
                }
            };
            server.state.add_traffic(traffic).await;
        };

        tokio::spawn(fut);
        Ok(Response::default())
    }

    async fn serve_connect_stream<I>(
        self: Arc<Self>,
        mut stream: I,
        scheme: Scheme,
        authority: Authority,
        traffic_done_tx: TrafficDoneSender,
        peer: Option<crate::commerce::http::PeerAddress>,
        connection: crate::fingerprint::passive::ConnectionEvidence,
    ) -> Result<(), Box<dyn std::error::Error + Sync + Send>>
    where
        I: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let prefix = crate::fingerprint::passive::http_prefix(&mut stream).await;
        if let Some(c) = &self.commerce {
            crate::fingerprint::passive::record_header_order(
                &c.db,
                &connection.connection_id,
                &prefix,
            )?;
        }
        let stream = Rewind::new_buffered(stream, Bytes::from(prefix));
        let service = service_fn(|mut req: Request| {
            if let Some(peer) = peer {
                req.extensions_mut().insert(peer);
            }
            req.extensions_mut().insert(connection.clone());
            if req.version() == hyper::Version::HTTP_10 || req.version() == hyper::Version::HTTP_11
            {
                let (mut parts, body) = req.into_parts();

                parts.uri = {
                    let mut parts = parts.uri.into_parts();
                    parts.scheme = Some(scheme.clone());
                    parts.authority = Some(authority.clone());
                    Uri::from_parts(parts).expect("Failed to build URI")
                };

                req = Request::from_parts(parts, body);
            };

            self.clone().handle(req, traffic_done_tx.clone())
        });

        hyper_util::server::conn::auto::Builder::new(TokioExecutor::new())
            .serve_connection_with_upgrades(TokioIo::new(stream), service)
            .await
    }

    async fn process_proxy_res<T: Body<Data = Bytes> + Send + Sync + 'static>(
        &self,
        proxy_res: hyper::Response<T>,
        mut traffic: Traffic,
        traffic_done_tx: TrafficDoneSender,
    ) -> Result<Response, hyper::Error> {
        let proxy_res = {
            let (parts, body) = proxy_res.into_parts();
            Response::from_parts(parts, body.map_err(|_| anyhow!("Invalid response")).boxed())
        };

        let proxy_res_version = proxy_res.version();
        let proxy_res_status = proxy_res.status();
        let proxy_res_headers = proxy_res.headers().clone();

        let content_type = proxy_res_headers
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();

        traffic.check_match(is_match_type(&self.mime_filters, content_type));

        let mut res = Response::default();

        let mut encoding = String::new();
        for (key, value) in proxy_res_headers.iter() {
            if key == CONTENT_ENCODING {
                encoding = value.to_str().map(|v| v.to_string()).unwrap_or_default();
            }
            res.headers_mut().insert(key.clone(), value.clone());
        }

        traffic
            .set_res_status(proxy_res_status)
            .set_http_version(&proxy_res_version)
            .set_res_headers(&proxy_res_headers);

        *res.status_mut() = proxy_res_status;

        let res_body_file = if traffic.valid {
            match self.res_body_file(&mut traffic, &encoding) {
                Ok(v) => Some(v),
                Err(err) => {
                    return self
                        .internal_server_error(err, traffic, traffic_done_tx)
                        .await;
                }
            }
        } else {
            None
        };

        let res_body = BodyWrapper::new(
            proxy_res.into_body(),
            res_body_file,
            Some((traffic.gid, traffic_done_tx)),
        );

        *res.body_mut() = BoxBody::new(res_body);

        self.state.add_traffic(traffic).await;

        Ok(res)
    }

    async fn internal_server_error<T: std::fmt::Display>(
        &self,
        error: T,
        mut traffic: Traffic,
        traffic_done_tx: TrafficDoneSender,
    ) -> Result<Response, hyper::Error> {
        let mut res = Response::default();
        *res.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;

        let gid = traffic.gid;
        traffic.add_error(error.to_string());
        self.state.add_traffic(traffic).await;
        let _ = traffic_done_tx.send((gid, 0));

        Ok(res)
    }

    fn req_body_file(&self, traffic: &mut Traffic) -> Result<File> {
        let mime = extract_mime(&traffic.req_headers);
        let ext_name = to_ext_name(mime);
        let path = self
            .temp_dir
            .join(format!("{:05}-req{ext_name}", traffic.gid));
        let file = File::create(&path).with_context(|| {
            format!(
                "Failed to create file '{}' to store request body",
                path.display()
            )
        })?;
        traffic.set_req_body_file(&path);
        Ok(file)
    }

    fn res_body_file(&self, traffic: &mut Traffic, encoding: &str) -> Result<File> {
        let mime = extract_mime(&traffic.res_headers);
        let ext = to_ext_name(mime);
        let encoding_ext = match ENCODING_EXTS.iter().find(|(v, _)| *v == encoding) {
            Some((_, encoding_ext)) => encoding_ext,
            None => "",
        };
        let path = self
            .temp_dir
            .join(format!("{:05}-res{ext}{encoding_ext}", traffic.gid));
        let file = File::create(&path).with_context(|| {
            format!(
                "Failed to create file '{}' to store response body",
                path.display()
            )
        })?;
        traffic.set_res_body_file(&path);
        Ok(file)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PrintMode {
    Nothing,
    Oneline,
    #[default]
    Markdown,
}

pin_project! {
    pub struct BodyWrapper<B> {
        #[pin]
        inner: B,
        file: Option<File>,
        traffic_done: Option<(usize, TrafficDoneSender)>,
        raw_size: u64,
    }
    impl<B> PinnedDrop for BodyWrapper<B> {
        fn drop(this: Pin<&mut Self>) {
            if let Some((gid, traffic_done_tx)) = this.traffic_done.as_ref() {
                let _ = traffic_done_tx.send((*gid, this.raw_size));
            }
        }
     }
}

impl<B> BodyWrapper<B> {
    pub fn new(
        inner: B,
        file: Option<File>,
        traffic_done: Option<(usize, TrafficDoneSender)>,
    ) -> Self {
        Self {
            inner,
            file,
            traffic_done,
            raw_size: 0,
        }
    }
}

impl<B> Body for BodyWrapper<B>
where
    B: Body<Data = Bytes> + Send + Sync + 'static,
{
    type Data = B::Data;
    type Error = B::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<hyper::body::Frame<Self::Data>, Self::Error>>> {
        let mut this = self.project();
        match Pin::new(&mut this.inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => match frame.into_data() {
                Ok(data) => {
                    if let Some(file) = this.file.as_mut() {
                        let _ = file.write_all(&data);
                    }
                    *this.raw_size += data.len() as u64;
                    Poll::Ready(Some(Ok(Frame::data(data))))
                }
                Err(e) => Poll::Ready(Some(Ok(e))),
            },
            Poll::Ready(Some(Err(e))) => Poll::Ready(Some(Err(e))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

fn set_res_body<T: std::fmt::Display>(res: &mut Response, body: T) {
    let body = Bytes::from(body.to_string());
    set_res_bytes(res, body, false);
}

fn set_res_bytes(res: &mut Response, body: Bytes, is_head: bool) {
    if let Ok(header_value) = HeaderValue::from_str(&body.len().to_string()) {
        res.headers_mut().insert(CONTENT_LENGTH, header_value);
    }
    let payload = if is_head { Bytes::new() } else { body };
    *res.body_mut() = Full::new(payload).map_err(|err| anyhow!("{err}")).boxed();
}

fn write_asset_response(
    res: &mut Response,
    bytes: Bytes,
    mime: &str,
    cache_immutable: bool,
    is_head: bool,
) -> Result<()> {
    res.headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_str(mime)?);
    res.headers_mut().insert(
        CACHE_CONTROL,
        HeaderValue::from_static(if cache_immutable {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        }),
    );
    set_res_bytes(res, bytes, is_head);
    Ok(())
}

fn percent_decode_path(path: &str) -> Option<String> {
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(out).ok()?;
    if decoded.contains('\0') || decoded.contains('\\') {
        return None;
    }
    Some(decoded)
}

fn has_path_traversal(decoded: &str) -> bool {
    decoded.contains('\\') || decoded.contains('\0') || decoded.split('/').any(|seg| seg == "..")
}

fn dashboard_candidates(decoded: &str) -> Vec<String> {
    let trimmed = decoded.trim_end_matches('/');
    if trimmed.is_empty() {
        vec!["/index.html".to_string()]
    } else {
        vec![
            decoded.to_string(),
            format!("{trimmed}/index.html"),
            format!("{trimmed}.html"),
        ]
    }
}

fn dashboard_mime_for_path(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=UTF-8",
        Some("css") => "text/css; charset=UTF-8",
        Some("js" | "mjs") => "application/javascript; charset=UTF-8",
        Some("json" | "map") => "application/json; charset=UTF-8",
        Some("txt") => "text/plain; charset=UTF-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        _ => "application/octet-stream",
    }
}

async fn read_dir_asset(
    base_dir: &std::path::Path,
    rel_path: &str,
) -> Option<(Vec<u8>, &'static str)> {
    let rel = rel_path.strip_prefix('/')?;
    if rel.is_empty() || rel.ends_with('/') || rel.contains('\\') || rel.contains('\0') {
        return None;
    }
    let mut candidate = base_dir.to_path_buf();
    let mut has_segment = false;
    for comp in std::path::Path::new(rel).components() {
        match comp {
            std::path::Component::Normal(seg) => {
                if seg == ".." || seg == "." {
                    return None;
                }
                candidate.push(seg);
                has_segment = true;
            }
            _ => return None,
        }
    }
    if !has_segment {
        return None;
    }
    let canon_base = tokio::fs::canonicalize(base_dir).await.ok()?;
    let canon_file = tokio::fs::canonicalize(&candidate).await.ok()?;
    if !canon_file.starts_with(&canon_base) {
        return None;
    }
    let meta = tokio::fs::metadata(&canon_file).await.ok()?;
    if !meta.is_file() {
        return None;
    }
    let bytes = tokio::fs::read(&canon_file).await.ok()?;
    Some((bytes, dashboard_mime_for_path(&canon_file)))
}

fn lookup_compiled_asset(rel_path: &str) -> Option<(&'static str, &'static [u8])> {
    if let Ok(idx) = DASHBOARD_ASSETS.binary_search_by_key(&rel_path, |(k, _, _)| *k) {
        let (_, mime, bytes) = DASHBOARD_ASSETS[idx];
        Some((mime, bytes))
    } else {
        DASHBOARD_ASSETS
            .iter()
            .find(|(k, _, _)| *k == rel_path)
            .map(|(_, mime, bytes)| (*mime, *bytes))
    }
}

fn set_cors_header(res: &mut Response) {
    res.headers_mut().insert(
        hyper::header::ACCESS_CONTROL_ALLOW_ORIGIN,
        hyper::header::HeaderValue::from_static("*"),
    );
    res.headers_mut().insert(
        hyper::header::ACCESS_CONTROL_ALLOW_METHODS,
        hyper::header::HeaderValue::from_static("GET,POST,PUT,PATCH,DELETE"),
    );
    res.headers_mut().insert(
        hyper::header::ACCESS_CONTROL_ALLOW_HEADERS,
        hyper::header::HeaderValue::from_static("Content-Type,Authorization"),
    );
}

fn ndjson_frame<T: Serialize>(head: &T) -> Frame<Bytes> {
    let data = match serde_json::to_string(head) {
        Ok(data) => format!("{data}\n"),
        Err(_) => String::new(),
    };
    Frame::data(Bytes::from(data))
}

fn redact_mcp_session_secret_in_value(val: &mut serde_json::Value) -> bool {
    let mut changed = false;
    match val {
        serde_json::Value::Object(map) => {
            if let Some(v) = map.get_mut("outrider/session_id")
                && v.as_str() != Some("[redacted]")
            {
                *v = serde_json::Value::String("[redacted]".into());
                changed = true;
            }
            for v in map.values_mut() {
                if redact_mcp_session_secret_in_value(v) {
                    changed = true;
                }
            }
        }
        serde_json::Value::Array(arr) => {
            for v in arr.iter_mut() {
                if redact_mcp_session_secret_in_value(v) {
                    changed = true;
                }
            }
        }
        _ => {}
    }
    changed
}

fn redact_mcp_req_body_file(path: &str) {
    let Ok(bytes) = std::fs::read(path) else {
        return;
    };
    if !std::str::from_utf8(&bytes).is_ok_and(|s| s.contains("outrider/session_id")) {
        return;
    }
    if let Ok(mut val) = serde_json::from_slice::<serde_json::Value>(&bytes)
        && redact_mcp_session_secret_in_value(&mut val)
        && let Ok(serialized) = serde_json::to_vec(&val)
    {
        let _ = std::fs::write(path, serialized);
    }
}

fn extract_json_cents_val(v: &serde_json::Value) -> Option<i64> {
    match v {
        serde_json::Value::Number(n) => n.as_i64().filter(|&c| c >= 0),
        serde_json::Value::String(s) => s.trim().parse::<i64>().ok().filter(|&c| c >= 0),
        _ => None,
    }
}

fn extract_ap2_mandate_cents(envelope: &serde_json::Value) -> Option<i64> {
    envelope
        .get("checkout_mandate")
        .or_else(|| envelope.get("CheckoutMandate"))
        .and_then(|m| m.get("total_cents").or_else(|| m.get("amount_cents")))
        .and_then(extract_json_cents_val)
        .or_else(|| {
            envelope
                .get("payment_mandate")
                .or_else(|| envelope.get("PaymentMandate"))
                .and_then(|m| m.get("max_amount_cents").or_else(|| m.get("amount_cents")))
                .and_then(extract_json_cents_val)
        })
}

fn extract_json_price_cents(val: &serde_json::Value) -> Option<i64> {
    for key in ["offer_cents", "price_cents", "bid_cents", "amount_cents", "total_cents"] {
        if let Some(c) = val.get(key).and_then(extract_json_cents_val) {
            return Some(c);
        }
    }
    if let Some(c) = val
        .get("totals")
        .and_then(|t| t.get("total").or_else(|| t.get("total_price")))
        .and_then(extract_json_cents_val)
    {
        return Some(c);
    }
    if let Some(c) = val
        .get("payment_token")
        .and_then(|p| p.get("amount_cents"))
        .and_then(extract_json_cents_val)
    {
        return Some(c);
    }
    if let Some(c) = val
        .get("ap2_mandate")
        .and_then(extract_ap2_mandate_cents)
        .or_else(|| {
            val.get("payment_data")
                .and_then(|p| p.get("ap2_mandate"))
                .and_then(extract_ap2_mandate_cents)
        })
        .or_else(|| extract_ap2_mandate_cents(val))
    {
        return Some(c);
    }
    if let Some(parts) = val
        .get("params")
        .and_then(|p| p.get("message"))
        .and_then(|m| m.get("parts"))
        .and_then(serde_json::Value::as_array)
    {
        for part in parts {
            for key in ["bid_cents", "price_cents", "offer_cents", "amount_cents"] {
                if let Some(c) = part
                    .get("data")
                    .and_then(|d| d.get(key))
                    .and_then(extract_json_cents_val)
                    .or_else(|| part.get(key).and_then(extract_json_cents_val))
                {
                    return Some(c);
                }
            }
        }
    }
    None
}

fn ignore_tungstenite_error(err: &tungstenite::Error) -> bool {
    matches!(
        err,
        tungstenite::Error::ConnectionClosed
            | tungstenite::Error::AlreadyClosed
            | tungstenite::Error::Protocol(
                tungstenite::error::ProtocolError::ResetWithoutClosingHandshake
            )
    )
}

#[cfg(test)]
mod tests {
    use super::extract_json_price_cents;
    use serde_json::json;

    #[test]
    fn extracts_nested_acp_a2a_and_ucp_price_cents() {
        assert_eq!(
            extract_json_price_cents(&json!({"offer_cents": 19900})),
            Some(19900)
        );
        assert_eq!(
            extract_json_price_cents(&json!({"totals": {"total": 24900}})),
            Some(24900)
        );
        assert_eq!(
            extract_json_price_cents(&json!({"payment_token": {"amount_cents": 14940}})),
            Some(14940)
        );
        assert_eq!(
            extract_json_price_cents(&json!({"payment_mandate": {"max_amount_cents": 20900}})),
            Some(20900)
        );
        assert_eq!(
            extract_json_price_cents(&json!({
                "ap2_mandate": {
                    "checkout_mandate": {"total_cents": 20315},
                    "payment_mandate": {"max_amount_cents": 40000}
                }
            })),
            Some(20315)
        );
        assert_eq!(
            extract_json_price_cents(&json!({
                "ap2_mandate": {
                    "PaymentMandate": {"amount_cents": 21500}
                }
            })),
            Some(21500)
        );
        assert_eq!(
            extract_json_price_cents(&json!({
                "payment_data": {
                    "ap2_mandate": {
                        "CheckoutMandate": {"total_cents": 14940},
                        "PaymentMandate": {"max_amount_cents": 35000}
                    }
                }
            })),
            Some(14940)
        );
        assert_eq!(
            extract_json_price_cents(&json!({
                "payment_data": {
                    "ap2_mandate": {
                        "payment_mandate": {"max_amount_cents": 24900}
                    }
                }
            })),
            Some(24900)
        );
        assert_eq!(
            extract_json_price_cents(&json!({
                "jsonrpc": "2.0",
                "method": "message/send",
                "params": {
                    "message": {
                        "parts": [
                            {"kind": "data", "data": {"sku": "PRO-ANC-900", "bid_cents": 16500}}
                        ]
                    }
                }
            })),
            Some(16500)
        );
        assert_eq!(
            extract_json_price_cents(&json!({
                "params": {
                    "message": {
                        "parts": [{"bid_cents": 17500}]
                    }
                }
            })),
            Some(17500)
        );
        assert_eq!(extract_json_price_cents(&json!({"sku": "PRO-ANC-900"})), None);
    }
}
