//! Access-token validation using the issuer's public signing keys.
//!
//! Two issuers are supported while the platform moves: Supabase Auth (the
//! original, selected by `SupabaseAuth::new`) and an external `OpenID` Connect
//! identity provider (`SupabaseAuth::identity`). With the identity provider the
//! token's subject is not HTP's user id; it is resolved through the data API's
//! `ensure_user` function, which also creates the account at first sign-in.

use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::{
    Json,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, jwk::JwkSet};
use serde::Deserialize;
use serde_json::json;
use tokio::{sync::Mutex, time::Instant};
use uuid::Uuid;

/// The Supabase project used by this application.
pub const SUPABASE_URL: &str = "https://supabase.hatchtech.dev";
const CACHE_TTL: Duration = Duration::from_secs(300);
const REFRESH_INTERVAL: Duration = Duration::from_secs(30);

/// Shared verifier and public-key cache. Contains no private signing keys.
#[derive(Clone)]
pub struct SupabaseAuth {
    issuer: String,
    jwks_url: String,
    client: reqwest::Client,
    cache: Arc<Mutex<KeyCache>>,
    identity: Option<Arc<Identity>>,
}

/// Settings for an external identity provider and the subject-to-user mapping.
struct Identity {
    audience: String,
    data_url: String,
    service_token: String,
    users: Mutex<HashMap<String, Uuid>>,
}

/// Resolved subjects kept in memory. Cleared when full; a miss costs one request.
const USER_CACHE_LIMIT: usize = 10_000;

#[derive(Default)]
struct KeyCache {
    fetched_at: Option<Instant>,
    keys: JwkSet,
}

/// Identity verified by the authentication middleware.
#[derive(Clone, Debug)]
pub struct AuthenticatedUser {
    pub id: Uuid,
}

#[derive(Deserialize)]
struct Claims {
    sub: Uuid,
    role: String,
    is_anonymous: bool,
}

#[derive(Deserialize)]
struct IdentityClaims {
    sub: String,
}

impl SupabaseAuth {
    /// The OAuth authorization server that issues tokens for this API.
    pub(crate) fn authorization_server(&self) -> &str {
        &self.issuer
    }
    /// Create a verifier for a trusted Supabase project URL.
    /// Only configure URLs controlled by the operator, never by a request.
    #[must_use]
    pub fn new(project_url: &str) -> Self {
        let issuer = format!("{}/auth/v1", project_url.trim_end_matches('/'));
        Self {
            jwks_url: format!("{issuer}/.well-known/jwks.json"),
            issuer,
            client: reqwest::Client::new(),
            cache: Arc::default(),
            identity: None,
        }
    }

    /// Create a verifier for an external identity provider.
    ///
    /// `audience` must appear in the token's `aud`. `data_url` is the data
    /// gateway origin and `service_token` the service-role token used to
    /// resolve a subject to HTP's user id. Configure these from operator
    /// settings only, never from a request.
    #[must_use]
    pub fn identity(
        issuer: &str,
        jwks_url: &str,
        audience: &str,
        data_url: &str,
        service_token: &str,
    ) -> Self {
        Self {
            issuer: issuer.to_owned(),
            jwks_url: jwks_url.to_owned(),
            client: reqwest::Client::new(),
            cache: Arc::default(),
            identity: Some(Arc::new(Identity {
                audience: audience.to_owned(),
                data_url: data_url.trim_end_matches('/').to_owned(),
                service_token: service_token.to_owned(),
                users: Mutex::default(),
            })),
        }
    }

    /// The identity provider when `HTP_IDENTITY_ISSUER` is set, otherwise Supabase Auth.
    ///
    /// # Panics
    /// Panics at startup when the identity provider is selected but one of
    /// `HTP_IDENTITY_JWKS_URL`, `HTP_IDENTITY_AUDIENCE`, `HTP_DATA_URL` or
    /// `HTP_SERVICE_TOKEN` is missing.
    #[must_use]
    pub fn from_env() -> Self {
        let Ok(issuer) = std::env::var("HTP_IDENTITY_ISSUER") else {
            let project_url =
                std::env::var("SUPABASE_URL").unwrap_or_else(|_| SUPABASE_URL.to_owned());
            return Self::new(&project_url);
        };
        let required = |name: &str| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| panic!("{name} is required with HTP_IDENTITY_ISSUER"))
        };
        Self::identity(
            &issuer,
            &required("HTP_IDENTITY_JWKS_URL"),
            &required("HTP_IDENTITY_AUDIENCE"),
            &required("HTP_DATA_URL"),
            &required("HTP_SERVICE_TOKEN"),
        )
    }

    pub(crate) async fn verify(&self, token: &str) -> Result<AuthenticatedUser, AuthError> {
        let jwt_header = decode_header(token).map_err(|_| AuthError::InvalidToken)?;
        // Never accept symmetric keys or let an untrusted token select a key URL.
        let expected_alg = match jwt_header.alg {
            Algorithm::ES256 => jsonwebtoken::jwk::KeyAlgorithm::ES256,
            Algorithm::RS256 => jsonwebtoken::jwk::KeyAlgorithm::RS256,
            _ => return Err(AuthError::InvalidToken),
        };
        let kid = jwt_header.kid.ok_or(AuthError::InvalidToken)?;
        let key = {
            let mut cache = self.cache.lock().await;
            let age = cache.fetched_at.map(|instant| instant.elapsed());
            let expired = age.is_none_or(|age| age >= CACHE_TTL);
            let unknown_key = cache.keys.find(&kid).is_none();
            let can_refresh = age.is_none_or(|age| age >= REFRESH_INTERVAL);
            if expired || (unknown_key && can_refresh) {
                let keys = self
                    .client
                    .get(&self.jwks_url)
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await
                    .map_err(|_| AuthError::Unavailable)?
                    .error_for_status()
                    .map_err(|_| AuthError::Unavailable)?
                    .json::<JwkSet>()
                    .await
                    .map_err(|_| AuthError::Unavailable)?;
                cache.keys = keys;
                cache.fetched_at = Some(Instant::now());
            }
            let jwk = cache.keys.find(&kid).ok_or(AuthError::InvalidToken)?;
            if jwk.common.key_algorithm != Some(expected_alg)
                || jwk
                    .common
                    .public_key_use
                    .as_ref()
                    .is_some_and(|usage| *usage != jsonwebtoken::jwk::PublicKeyUse::Signature)
                || jwk
                    .common
                    .key_operations
                    .as_ref()
                    .is_some_and(|operations| {
                        !operations.contains(&jsonwebtoken::jwk::KeyOperations::Verify)
                    })
            {
                return Err(AuthError::InvalidToken);
            }
            DecodingKey::from_jwk(jwk).map_err(|_| AuthError::InvalidToken)?
        };

        let mut validation = Validation::new(jwt_header.alg);
        validation.set_issuer(&[&self.issuer]);
        validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
        validation.validate_nbf = true;
        validation.leeway = 0;
        if let Some(identity) = &self.identity {
            // `aud` may be a list; one entry must be this API's audience.
            validation.set_audience(&[&identity.audience]);
            let claims = decode::<IdentityClaims>(token, &key, &validation)
                .map_err(|_| AuthError::InvalidToken)?
                .claims;
            if claims.sub.is_empty() || claims.sub.len() > 200 {
                return Err(AuthError::InvalidToken);
            }
            return self.resolve_user(identity, &claims.sub).await;
        }
        validation.set_audience(&["authenticated"]);
        let claims = decode::<Claims>(token, &key, &validation)
            .map_err(|_| AuthError::InvalidToken)?
            .claims;
        if claims.role != "authenticated" || claims.is_anonymous || claims.sub.is_nil() {
            return Err(AuthError::InvalidToken);
        }
        Ok(AuthenticatedUser { id: claims.sub })
    }
}

impl SupabaseAuth {
    /// HTP's user id for a verified subject, creating the account at first sign-in.
    async fn resolve_user(
        &self,
        identity: &Identity,
        subject: &str,
    ) -> Result<AuthenticatedUser, AuthError> {
        if let Some(id) = identity.users.lock().await.get(subject) {
            return Ok(AuthenticatedUser { id: *id });
        }
        let id = self
            .client
            .post(format!("{}/rest/v1/rpc/ensure_user", identity.data_url))
            .bearer_auth(&identity.service_token)
            .json(&json!({"p_issuer": self.issuer, "p_subject": subject}))
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|_| AuthError::Unavailable)?
            .error_for_status()
            .map_err(|_| AuthError::Unavailable)?
            .json::<Uuid>()
            .await
            .map_err(|_| AuthError::Unavailable)?;
        if id.is_nil() {
            return Err(AuthError::Unavailable);
        }
        let mut users = identity.users.lock().await;
        if users.len() >= USER_CACHE_LIMIT {
            users.clear();
        }
        users.insert(subject.to_owned(), id);
        Ok(AuthenticatedUser { id })
    }
}

pub(crate) async fn require_user(
    State(auth): State<SupabaseAuth>,
    mut request: Request,
    next: Next,
) -> Response {
    let verified = match bearer_token(request.headers()) {
        Ok(token) => auth.verify(token).await,
        Err(error) => Err(error),
    };
    let user = match verified {
        Ok(user) => user,
        Err(error) => {
            let mut response = error.into_response();
            if response.status() == StatusCode::UNAUTHORIZED {
                let challenge = format!(
                    "Bearer realm=\"htp\", resource_metadata=\"{}\", scope=\"openid offline_access\"",
                    crate::oauth::metadata_url()
                );
                response.headers_mut().insert(
                    header::WWW_AUTHENTICATE,
                    HeaderValue::from_str(&challenge).expect("valid OAuth challenge"),
                );
            }
            return response;
        }
    };
    request.extensions_mut().insert(user);
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

pub(crate) fn bearer_token(headers: &HeaderMap) -> Result<&str, AuthError> {
    if headers.get_all(header::AUTHORIZATION).iter().count() != 1 {
        return Err(AuthError::InvalidToken);
    }
    let (scheme, token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split_once(' '))
        .ok_or(AuthError::InvalidToken)?;
    if !scheme.eq_ignore_ascii_case("bearer")
        || token.is_empty()
        || token.len() > 8192
        || token.bytes().any(|byte| byte.is_ascii_whitespace())
    {
        return Err(AuthError::InvalidToken);
    }
    Ok(token)
}

pub(crate) enum AuthError {
    InvalidToken,
    Unavailable,
}

impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::InvalidToken => (
                StatusCode::UNAUTHORIZED,
                "A valid user access token is required",
            ),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "Authentication service is temporarily unavailable",
            ),
        };
        let mut response = (status, Json(json!({"error": message}))).into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        if status == StatusCode::UNAUTHORIZED {
            response.headers_mut().insert(
                header::WWW_AUTHENTICATE,
                HeaderValue::from_static("Bearer realm=\"htp\""),
            );
        }
        response
    }
}

#[cfg(test)]
mod identity_tests {
    use super::*;
    use axum::{Router, routing::get, routing::post};
    use jsonwebtoken::{EncodingKey, Header, encode, get_current_timestamp};
    use serde_json::Value;
    use std::sync::atomic::{AtomicUsize, Ordering};

    // Public test fixture only (the same key as tests/auth.rs).
    const TEST_KEY: &[u8] = b"-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgN259EDuuvQKvS3P1
X5TDF13Yw5yO5mxV69l/tGjWhV+hRANCAASZpPOvquuppgZnbUulhsGfVZYg3hNj
aKpDb+KKizP4pOlKiw3Ov4v43RK43imyuQMfaETyK/spnMZg78WYdE5w
-----END PRIVATE KEY-----";
    const ISSUER: &str = "https://id.fixture.test";
    const AUDIENCE: &str = "404989099288560163";
    const SUBJECT: &str = "404961330831884999";
    const USER: &str = "a19a3adb-148d-4714-9278-c2d709fe0ad1";

    struct Fixture {
        auth: SupabaseAuth,
        lookups: Arc<AtomicUsize>,
        server: tokio::task::JoinHandle<()>,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    async fn fixture(lookup_status: StatusCode) -> Fixture {
        let lookups = Arc::new(AtomicUsize::new(0));
        let hits = lookups.clone();
        let routes = Router::new()
            .route("/keys", get(async || Json(json!({"keys": [{"alg": "ES256", "kty": "EC", "crv": "P-256", "use": "sig", "kid": "test-key", "x": "maTzr6rrqaYGZ21LpYbBn1WWIN4TY2iqQ2_iiosz-KQ", "y": "6UqLDc6_i_jdErjeKbK5Ax9oRPIr-ymcxmDvxZh0TnA"}]}))))
            .route("/rest/v1/rpc/ensure_user", post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let hits = hits.clone();
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(headers["authorization"], "Bearer service-fixture");
                    assert_eq!(body, json!({"p_issuer": ISSUER, "p_subject": SUBJECT}));
                    (lookup_status, Json(json!(USER)))
                }
            }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        let auth = SupabaseAuth::identity(
            ISSUER,
            &format!("{url}/keys"),
            AUDIENCE,
            &url,
            "service-fixture",
        );
        Fixture {
            auth,
            lookups,
            server,
        }
    }

    // Shaped like the identity provider's access tokens: numeric subject, list audience, no role.
    fn claims() -> Value {
        json!({"iss": ISSUER, "sub": SUBJECT, "aud": ["404989105143874083", AUDIENCE],
               "exp": get_current_timestamp() + 600, "client_id": "404989105143874083"})
    }
    fn token(claims: &Value) -> String {
        let mut header = Header::new(Algorithm::ES256);
        header.kid = Some("test-key".to_owned());
        encode(
            &header,
            claims,
            &EncodingKey::from_ec_pem(TEST_KEY).unwrap(),
        )
        .unwrap()
    }
    fn with(key: &str, value: Value) -> Value {
        let mut claims = claims();
        claims[key] = value;
        claims
    }

    #[tokio::test]
    async fn identity_token_resolves_to_the_htp_user_once() {
        let fixture = fixture(StatusCode::OK).await;
        for _ in 0..2 {
            let user = fixture.auth.verify(&token(&claims())).await.ok().unwrap();
            assert_eq!(user.id, Uuid::parse_str(USER).unwrap());
        }
        assert_eq!(fixture.lookups.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.auth.authorization_server(), ISSUER);
    }

    #[tokio::test]
    async fn identity_tokens_that_fail_verification_never_reach_the_lookup() {
        let fixture = fixture(StatusCode::OK).await;
        let hs256 = encode(
            &Header::new(Algorithm::HS256),
            &claims(),
            &EncodingKey::from_secret(b"shared"),
        )
        .unwrap();
        let mut unknown_key = Header::new(Algorithm::ES256);
        unknown_key.kid = Some("other-key".to_owned());
        let refused = [
            token(&with("iss", json!("https://other.fixture.test"))),
            token(&with("aud", json!(["404989105143874083"]))),
            token(&with("aud", json!("authenticated"))),
            token(&with("exp", json!(get_current_timestamp() - 60))),
            token(&with("sub", json!(""))),
            token(&with("sub", json!("9".repeat(201)))),
            hs256,
            encode(
                &unknown_key,
                &claims(),
                &EncodingKey::from_ec_pem(TEST_KEY).unwrap(),
            )
            .unwrap(),
        ];
        for token in refused {
            assert!(matches!(
                fixture.auth.verify(&token).await,
                Err(AuthError::InvalidToken)
            ));
        }
        assert_eq!(fixture.lookups.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_failed_lookup_is_unavailable_and_is_not_cached() {
        let fixture = fixture(StatusCode::SERVICE_UNAVAILABLE).await;
        for _ in 0..2 {
            assert!(matches!(
                fixture.auth.verify(&token(&claims())).await,
                Err(AuthError::Unavailable)
            ));
        }
        assert_eq!(fixture.lookups.load(Ordering::SeqCst), 2);
    }
}
