//! Access-token validation using the issuer's public signing keys.
//!
//! Two issuers are supported while the platform moves: Supabase Auth (the
//! original, selected by `SupabaseAuth::new`) and an external `OpenID` Connect
//! identity provider (`SupabaseAuth::identity`). With the identity provider the
//! token's subject is not HTP's user id; it is resolved through the data API's
//! `ensure_user` function, which also creates the account at first sign-in.
//!
//! The provider gives automatically registered clients (agents) opaque access
//! tokens. Those cannot be checked by signature, so they are sent to the
//! provider's introspection endpoint. The data API only accepts signed tokens,
//! so for such a caller the request continues with a short-lived token signed
//! by HTP's own key that names the same HTP user.

use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::{
    Json,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use jsonwebtoken::{
    Algorithm, DecodingKey, EncodingKey, Header, Validation, decode, decode_header, encode,
    get_current_timestamp, jwk::JwkSet,
};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::{sync::Mutex, time::Instant};
use uuid::Uuid;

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
    /// Claim name and role key the token must carry, when access is by role.
    required_role: Option<(String, String)>,
    users: Mutex<HashMap<String, Uuid>>,
    opaque: Option<Opaque>,
    /// Admitted opaque tokens and the tokens minted for them, by SHA-256 digest.
    admitted: Mutex<HashMap<[u8; 32], (Uuid, Instant)>>,
}

/// Introspection of opaque tokens and the key for the tokens that replace them.
struct Opaque {
    introspection_url: String,
    client_id: String,
    client_secret: String,
    signing_key: EncodingKey,
    signing_kid: String,
}

/// How long an introspection result is trusted before the provider is asked again.
const ADMITTED_TTL: Duration = Duration::from_secs(60);
/// Lifetime of a token minted for one request's calls to the data API.
const FORWARD_TTL: u64 = 300;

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
    #[serde(flatten)]
    other: HashMap<String, serde_json::Value>,
}

impl SupabaseAuth {
    /// The OAuth authorization server that issues tokens for this API.
    pub(crate) fn authorization_server(&self) -> &str {
        &self.issuer
    }
    /// A verifier for test fixtures: tokens issued at `<url>/auth/v1` whose
    /// subject is already the HTP user id. The server never selects it.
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
                required_role: None,
                users: Mutex::default(),
                opaque: None,
                admitted: Mutex::default(),
            })),
        }
    }

    /// Requires `role` as a key of the object claim `claim`.
    ///
    /// The provider puts any project a client asks for into the audience, so
    /// the audience alone does not show that a person was given access. The
    /// role is granted to a person by an administrator.
    #[must_use]
    pub fn requiring_role(mut self, claim: &str, role: &str) -> Self {
        if let Some(identity) = self.identity.as_mut().and_then(Arc::get_mut) {
            identity.required_role = Some((claim.to_owned(), role.to_owned()));
        }
        self
    }

    /// Accepts opaque access tokens by asking the provider's introspection
    /// endpoint as the API client `client_id`. `signing_key_pem` is HTP's own
    /// RSA private key (key id `signing_kid`), whose public half the data API
    /// trusts.
    ///
    /// # Errors
    /// Returns an error when the key is not an RSA private key in PEM form.
    pub fn introspecting(
        mut self,
        introspection_url: &str,
        client_id: &str,
        client_secret: &str,
        signing_key_pem: &[u8],
        signing_kid: &str,
    ) -> Result<Self, jsonwebtoken::errors::Error> {
        let signing_key = EncodingKey::from_rsa_pem(signing_key_pem)?;
        if let Some(identity) = self.identity.as_mut().and_then(Arc::get_mut) {
            identity.opaque = Some(Opaque {
                introspection_url: introspection_url.to_owned(),
                client_id: client_id.to_owned(),
                client_secret: client_secret.to_owned(),
                signing_key,
                signing_kid: signing_kid.to_owned(),
            });
        }
        Ok(self)
    }

    /// The identity provider named by `HTP_IDENTITY_ISSUER`. Without it, the
    /// fixture verifier used by tests; the server binary refuses to start.
    ///
    /// # Panics
    /// Panics at startup when the identity provider is selected but one of
    /// `HTP_IDENTITY_JWKS_URL`, `HTP_IDENTITY_AUDIENCE`, `HTP_DATA_URL`,
    /// `HTP_SERVICE_TOKEN`, `HTP_IDENTITY_ROLE_CLAIM` or `HTP_IDENTITY_ROLE`
    /// is missing, or when `HTP_IDENTITY_INTROSPECTION_URL` is set without
    /// `HTP_IDENTITY_API_CLIENT_ID`, `HTP_IDENTITY_API_CLIENT_SECRET`,
    /// `HTP_SIGNING_KEY_PEM` (or `HTP_SIGNING_KEY_FILE`) and `HTP_SIGNING_KID`.
    #[must_use]
    pub fn from_env() -> Self {
        Self::build_from_env()
    }

    /// The process-wide verifier. Every route must use this one when the
    /// identity provider is configured: a request's token is replaced by a
    /// token this verifier minted and remembers (see `admit`), so a second
    /// verifier would refuse it.
    #[must_use]
    pub fn shared() -> Self {
        static SHARED: std::sync::OnceLock<SupabaseAuth> = std::sync::OnceLock::new();
        if std::env::var_os("HTP_IDENTITY_ISSUER").is_none() {
            return Self::build_from_env();
        }
        SHARED.get_or_init(Self::build_from_env).clone()
    }

    fn build_from_env() -> Self {
        let Ok(issuer) = std::env::var("HTP_IDENTITY_ISSUER") else {
            // Test fixtures only. The server refuses to start without the
            // identity provider settings (see `main`), and no host is assumed.
            let project_url =
                std::env::var("SUPABASE_URL").unwrap_or_else(|_| "http://127.0.0.1:1".to_owned());
            return Self::new(&project_url);
        };
        let required = |name: &str| {
            std::env::var(name)
                .ok()
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| panic!("{name} is required with HTP_IDENTITY_ISSUER"))
        };
        let auth = Self::identity(
            &issuer,
            &required("HTP_IDENTITY_JWKS_URL"),
            &required("HTP_IDENTITY_AUDIENCE"),
            &required("HTP_DATA_URL"),
            &required("HTP_SERVICE_TOKEN"),
        )
        .requiring_role(
            &required("HTP_IDENTITY_ROLE_CLAIM"),
            &required("HTP_IDENTITY_ROLE"),
        );
        let Ok(introspection_url) = std::env::var("HTP_IDENTITY_INTROSPECTION_URL") else {
            return auth;
        };
        // The key itself, or the path of a file that holds it.
        let signing_key = match std::env::var("HTP_SIGNING_KEY_FILE") {
            Ok(path) => std::fs::read_to_string(&path)
                .unwrap_or_else(|_| panic!("HTP_SIGNING_KEY_FILE cannot be read")),
            Err(_) => required("HTP_SIGNING_KEY_PEM"),
        };
        auth.introspecting(
            &introspection_url,
            &required("HTP_IDENTITY_API_CLIENT_ID"),
            &required("HTP_IDENTITY_API_CLIENT_SECRET"),
            signing_key.as_bytes(),
            &required("HTP_SIGNING_KID"),
        )
        .expect("the signing key is an RSA private key in PEM form")
    }

    /// Verifies the caller's token. The second value, when present, is the
    /// token the request must carry to the data API in place of the caller's.
    pub(crate) async fn admit(
        &self,
        token: &str,
    ) -> Result<(AuthenticatedUser, Option<String>), AuthError> {
        if let Some(identity) = &self.identity
            && let Some(opaque) = &identity.opaque
            && decode_header(token).is_err()
        {
            let user = self.introspect(identity, opaque, token).await?;
            let forward = Self::mint(identity, opaque, user.id).await?;
            return Ok((user, Some(forward)));
        }
        let user = self.verify(token).await?;
        // A signed provider token is replaced as well. The data API treats a
        // provider token as an anonymous request until its pre-request step,
        // so it answers a refused read or write with 401, which reads as an
        // ended session. With HTP's own token it answers 403.
        if let Some(identity) = &self.identity
            && let Some(opaque) = &identity.opaque
        {
            let forward = Self::mint(identity, opaque, user.id).await?;
            return Ok((user, Some(forward)));
        }
        Ok((user, None))
    }

    async fn introspect(
        &self,
        identity: &Identity,
        opaque: &Opaque,
        token: &str,
    ) -> Result<AuthenticatedUser, AuthError> {
        let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        if let Some((id, until)) = identity.admitted.lock().await.get(&digest)
            && Instant::now() < *until
        {
            return Ok(AuthenticatedUser { id: *id });
        }
        let body = form_urlencoded::Serializer::new(String::new())
            .append_pair("token", token)
            .finish();
        let answer = self
            .client
            .post(&opaque.introspection_url)
            .basic_auth(&opaque.client_id, Some(&opaque.client_secret))
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|_| AuthError::Unavailable)?
            .error_for_status()
            .map_err(|_| AuthError::Unavailable)?
            .json::<serde_json::Value>()
            .await
            .map_err(|_| AuthError::Unavailable)?;
        let now = get_current_timestamp();
        let expires = answer["exp"].as_u64().unwrap_or(0);
        let for_this_api = match &answer["aud"] {
            serde_json::Value::String(one) => *one == identity.audience,
            serde_json::Value::Array(list) => list.iter().any(|one| *one == *identity.audience),
            _ => false,
        };
        let subject = answer["sub"].as_str().unwrap_or_default();
        if answer["active"] != true
            || answer["iss"] != *self.issuer
            || !for_this_api
            || expires <= now
            || subject.is_empty()
            || subject.len() > 200
        {
            // Which check failed, never the token or its claims' values.
            tracing::warn!(
                "sign-in refused (introspection): active={} issuer_ok={} audience_ok={} unexpired={} subject_ok={}",
                answer["active"] == true,
                answer["iss"] == *self.issuer,
                for_this_api,
                expires > now,
                !subject.is_empty() && subject.len() <= 200,
            );
            return Err(AuthError::InvalidToken);
        }
        if let Some((claim, role)) = &identity.required_role
            && !answer[claim.as_str()]
                .as_object()
                .is_some_and(|roles| roles.contains_key(role))
        {
            tracing::warn!(
                "sign-in refused (introspection): role missing, roles_claim_present={}",
                !answer[claim.as_str()].is_null()
            );
            return Err(AuthError::Forbidden);
        }
        let user = self.resolve_user(identity, subject).await?;
        let ttl = ADMITTED_TTL.min(Duration::from_secs(expires - now));
        Self::remember(identity, digest, user.id, ttl).await;
        Ok(user)
    }

    /// A short-lived token for the data API, signed by HTP's own key. It is
    /// remembered so handlers that verify the request's token again accept it.
    async fn mint(identity: &Identity, opaque: &Opaque, user: Uuid) -> Result<String, AuthError> {
        let mut header = Header::new(Algorithm::RS256);
        header.kid = Some(opaque.signing_kid.clone());
        let now = get_current_timestamp();
        let claims = json!({"iss": "htp", "sub": user, "htp_role": "authenticated",
            "aud": [identity.audience], "iat": now, "exp": now + FORWARD_TTL});
        let token =
            encode(&header, &claims, &opaque.signing_key).map_err(|_| AuthError::Unavailable)?;
        let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        Self::remember(identity, digest, user, Duration::from_secs(FORWARD_TTL)).await;
        Ok(token)
    }

    async fn remember(identity: &Identity, digest: [u8; 32], user: Uuid, ttl: Duration) {
        let mut admitted = identity.admitted.lock().await;
        if admitted.len() >= USER_CACHE_LIMIT {
            let now = Instant::now();
            admitted.retain(|_, (_, until)| *until > now);
            if admitted.len() >= USER_CACHE_LIMIT {
                admitted.clear();
            }
        }
        admitted.insert(digest, (user, Instant::now() + ttl));
    }

    pub(crate) async fn verify(&self, token: &str) -> Result<AuthenticatedUser, AuthError> {
        // A token this process minted for an introspected caller (see `admit`).
        if let Some(identity) = &self.identity
            && identity.opaque.is_some()
        {
            let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
            if let Some((id, until)) = identity.admitted.lock().await.get(&digest)
                && Instant::now() < *until
            {
                return Ok(AuthenticatedUser { id: *id });
            }
        }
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
                .map_err(|error| {
                    tracing::warn!("sign-in refused (signed token): {:?}", error.kind());
                    AuthError::InvalidToken
                })?
                .claims;
            if claims.sub.is_empty() || claims.sub.len() > 200 {
                return Err(AuthError::InvalidToken);
            }
            if let Some((claim, role)) = &identity.required_role {
                let granted = claims
                    .other
                    .get(claim)
                    .and_then(serde_json::Value::as_object)
                    .is_some_and(|roles| roles.contains_key(role));
                if !granted {
                    tracing::warn!(
                        "sign-in refused (signed token): role missing, roles_claim_present={}",
                        claims.other.contains_key(claim)
                    );
                    return Err(AuthError::Forbidden);
                }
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
        Ok(token) => auth.admit(token).await,
        Err(error) => Err(error),
    };
    let (user, forward) = match verified {
        Ok(admitted) => admitted,
        Err(error) => {
            let mut response = error.into_response();
            if response.status() == StatusCode::UNAUTHORIZED {
                let challenge = format!(
                    "Bearer realm=\"htp\", resource_metadata=\"{}\", scope=\"{}\"",
                    crate::oauth::metadata_url(),
                    crate::oauth::challenge_scope()
                );
                response.headers_mut().insert(
                    header::WWW_AUTHENTICATE,
                    HeaderValue::from_str(&challenge).expect("valid OAuth challenge"),
                );
            }
            return response;
        }
    };
    if let Some(forward) = forward {
        // Handlers pass the request's token to the data API, which cannot
        // check an opaque token and reports refusals for a provider token as
        // an ended session.
        let Ok(value) = HeaderValue::from_str(&format!("Bearer {forward}")) else {
            return AuthError::Unavailable.into_response();
        };
        request.headers_mut().insert(header::AUTHORIZATION, value);
    }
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
    /// A valid token for a person who has not been given access.
    Forbidden,
    Unavailable,
}

impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        let (status, message) = match self {
            Self::InvalidToken => (
                StatusCode::UNAUTHORIZED,
                "A valid user access token is required",
            ),
            Self::Forbidden => (
                StatusCode::FORBIDDEN,
                "This account has not been given access",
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
    const ROLE_CLAIM: &str = "urn:zitadel:iam:org:project:404989099288560163:roles";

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
        )
        .requiring_role(ROLE_CLAIM, "user");
        Fixture {
            auth,
            lookups,
            server,
        }
    }

    // Shaped like the identity provider's access tokens: numeric subject, list
    // audience, and the project roles the person was granted.
    fn claims() -> Value {
        json!({"iss": ISSUER, "sub": SUBJECT, "aud": ["404989105143874083", AUDIENCE],
               "exp": get_current_timestamp() + 600, "client_id": "404989105143874083",
               ROLE_CLAIM: {"user": {"404961330831884576": "org.fixture.test"}}})
    }

    #[tokio::test]
    async fn identity_token_without_the_granted_role_is_forbidden_before_any_lookup() {
        let fixture = fixture(StatusCode::OK).await;
        let mut absent = claims();
        absent.as_object_mut().unwrap().remove(ROLE_CLAIM);
        let refused = [
            absent,
            with(ROLE_CLAIM, json!({"other": {}})),
            with(ROLE_CLAIM, json!(["user"])),
            with(ROLE_CLAIM, json!("user")),
        ];
        for claims in refused {
            assert!(matches!(
                fixture.auth.verify(&token(&claims)).await,
                Err(AuthError::Forbidden)
            ));
        }
        assert_eq!(fixture.lookups.load(Ordering::SeqCst), 0);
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

    // Test fixture only: generated for these tests and used nowhere else.
    const SIGNING_KEY: &[u8] = b"-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCICtKrdlrWYETM
DjpqlooQNSch7CxF5VnJnfmrmtb1LYe4wVSzPvFDHsET4HwLkqiMNQSfzCBweefC
yb1oNR2QZZtpVi5vc+Qq6DqkWyebIW3NdlyKoZ7WyDW8mlaIid/STyXJDaFiePTh
VsyF5fUDBod/nYyeRPXdD/h5QZN6KJNthldjNTxXLJuDafcHsWYQ/6Tm5kfKi/FJ
8ObEFDTPRJnq7ZLKJHWjb9ZqKEj9+t3m2lOZeaiOzvOrS33pUVQMivjY9iP4ovAy
lUobGo+YwTHbqS3KojQNvUsOlIUUNT4lVk6yTSGb3qqGUi3eH9uk5Lsoa+dN3TAI
B1y7ikaVAgMBAAECggEAEfuUQ3P+p+3LyklrMWG62E+eX56Pb6HUj5EhSqzKE1i0
YxizMIp2a8/p5825t/Hn87iiZtkdxKBooVf3gInc4ZR8yZzJwJPKKl3OOqGOB7SQ
hiNKMk0Q6QVIDSk9nQjUnEE4Fm6F0bV5cTv/BwgRrhez24ug5d7pvRH6X1TqwK/h
CVvUa4QOO/UdfVL+02nt4fcDeg76q7E83nOq/1FoDk7nq5FTWDx7XGHSwl92F8/E
ctWo19vAbeUaHZOySZpFs2EW4p+CV0XA564zuQYifhBmCX7lZEW22NsYZlLVMJWn
ggZW2wBa1zXe1iCqyOCIRL2i9HdUumDaD/WMeb3PtQKBgQDAIYh/fv6gNK0g64tg
TSsEC8jMme1Yf6Pkp22Ic64T2jmC8JOsGkqctGzfJHy8kYSzwylu9ypcSSHJMev4
qiv9gsjKO+xsOOdVqviI4YcGf60yp1KTqQhCTGlyPf1z5fAhugX9tSniAVf9TuXl
jsKh1kt5VlTPYcdAu2JnD4myGwKBgQC1RBr8s6Wj6AGbrWXW0AQGWz17GEUBxYuv
nhgdXIhO40jK9XmzVx1S+676VvNuqGUitE9p+3KLMlWbKVM7NnD6w1wLz5aHeBk3
QVZDibkFPFXsDvzjgFauzi8T9qUWsca/lF1Sg/FmkIvgT2dKew+IMpoX8aRmgb6C
jrPICV/1DwKBgHpy5LOdFFq2N8DLXcC6bbfeatM7JvFIKAQKUNyuHTu50P2KphMB
jpvgwaJVdsoXVCPdNgLqs6ytT0MS9fk9O1wOhjmdh0hR293VYSCb25pgtNmbmh1R
lVnrqSiOKYI8AZb9H+RaGZ9Yi+N87TgojBLoqKFkTBj/kCXJRyW32WIRAoGAGJxQ
lbLGcISVg099njbL9Rj6NfZLmDv8BTIP0By6HQva3EOL7H+NabDmRvL7RjDy2k1k
4tzS5ndFDDYGKOnxWPqhSrE6nNX/hnMGhVDzn/RbLhuy1iicnEs+NRWtwHEOrQA1
03g6lFRXyXK+cWxX5YQJS+rxCUHgXdWGL0imkJ0CgYBolqbgk+a+AISvLdMIPB9F
pYv1zFHHt/2iK4HdqbPl04yKNjN2GbFWZup9AQNDnEYe5IMh/0Hgv8dLlec/Mas3
QlhuqEjUSDaNw/JXGgEByQQ0YOaeEStR9W6PTlWhM7nN7XvRqbiFWz9r9ZGWPlIM
jTCq15D9soMut3r7v7wlXA==
-----END PRIVATE KEY-----";

    /// The fixture with an introspection endpoint that answers `answer` for any token.
    async fn opaque_fixture(answer: Value) -> (Fixture, Arc<AtomicUsize>) {
        let asked = Arc::new(AtomicUsize::new(0));
        let hits = asked.clone();
        let routes = Router::new().route(
            "/introspect",
            post(move |headers: HeaderMap, body: String| {
                let (hits, answer) = (hits.clone(), answer.clone());
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    // api-client:api-secret
                    assert_eq!(
                        headers["authorization"],
                        "Basic YXBpLWNsaWVudDphcGktc2VjcmV0"
                    );
                    assert_eq!(body, "token=opaque.v1.token.with.dots");
                    Json(answer)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/introspect", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        let mut fixture = fixture(StatusCode::OK).await;
        // The settings can only be changed while the verifier is not shared.
        let auth = std::mem::replace(&mut fixture.auth, SupabaseAuth::new("http://127.0.0.1:1"));
        fixture.auth = auth
            .introspecting(&url, "api-client", "api-secret", SIGNING_KEY, "htp-test")
            .unwrap();
        (fixture, asked)
    }
    fn introspection() -> Value {
        json!({"active": true, "iss": ISSUER, "sub": SUBJECT, "aud": [AUDIENCE],
               "exp": get_current_timestamp() + 600,
               ROLE_CLAIM: {"user": {"404961330831884576": "org.fixture.test"}}})
    }
    const OPAQUE: &str = "opaque.v1.token.with.dots";

    #[tokio::test]
    async fn opaque_token_is_introspected_once_and_replaced_by_an_htp_token() {
        let (fixture, asked) = opaque_fixture(introspection()).await;
        let (user, forward) = fixture.auth.admit(OPAQUE).await.ok().unwrap();
        assert_eq!(user.id, Uuid::parse_str(USER).unwrap());
        let forward = forward.unwrap();
        let header = decode_header(&forward).unwrap();
        assert_eq!(
            (header.alg, header.kid.as_deref()),
            (Algorithm::RS256, Some("htp-test"))
        );
        let payload = base64::Engine::decode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            forward.split('.').nth(1).unwrap(),
        )
        .unwrap();
        let minted: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(minted["iss"], "htp");
        assert_eq!(minted["sub"], USER);
        assert_eq!(minted["htp_role"], "authenticated");
        assert_eq!(minted["aud"], json!([AUDIENCE]));
        assert!(minted["exp"].as_u64().unwrap() <= get_current_timestamp() + FORWARD_TTL);
        // A handler that verifies the request's (replaced) token again accepts it.
        assert_eq!(
            fixture.auth.verify(&forward).await.ok().unwrap().id,
            user.id
        );
        // A second request with the same opaque token does not ask the provider again.
        fixture.auth.admit(OPAQUE).await.ok().unwrap();
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        assert_eq!(fixture.lookups.load(Ordering::SeqCst), 1);
        // A signed token takes the signature path, without asking the provider,
        // and is replaced too: the data API reports refusals for a provider
        // token as an ended session.
        let (signed_user, signed_forward) =
            fixture.auth.admit(&token(&claims())).await.ok().unwrap();
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        let signed_forward = signed_forward.unwrap();
        assert_eq!(
            decode_header(&signed_forward).unwrap().kid.as_deref(),
            Some("htp-test")
        );
        assert_eq!(
            fixture.auth.verify(&signed_forward).await.ok().unwrap().id,
            signed_user.id
        );
    }

    #[tokio::test]
    async fn opaque_tokens_the_provider_does_not_vouch_for_are_refused() {
        let mut inactive = introspection();
        inactive["active"] = json!(false);
        let mut other_issuer = introspection();
        other_issuer["iss"] = json!("https://other.fixture.test");
        let mut other_audience = introspection();
        other_audience["aud"] = json!(["404989105143874083"]);
        let mut expired = introspection();
        expired["exp"] = json!(get_current_timestamp() - 1);
        let mut no_subject = introspection();
        no_subject.as_object_mut().unwrap().remove("sub");
        for answer in [
            json!({"active": false}),
            inactive,
            other_issuer,
            other_audience,
            expired,
            no_subject,
        ] {
            let (fixture, _) = opaque_fixture(answer).await;
            assert!(matches!(
                fixture.auth.admit(OPAQUE).await,
                Err(AuthError::InvalidToken)
            ));
            assert_eq!(fixture.lookups.load(Ordering::SeqCst), 0);
        }
        let mut no_role = introspection();
        no_role.as_object_mut().unwrap().remove(ROLE_CLAIM);
        let (fixture, _) = opaque_fixture(no_role).await;
        assert!(matches!(
            fixture.auth.admit(OPAQUE).await,
            Err(AuthError::Forbidden)
        ));
        assert_eq!(fixture.lookups.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn opaque_tokens_are_refused_when_introspection_is_not_configured() {
        let fixture = fixture(StatusCode::OK).await;
        assert!(matches!(
            fixture.auth.admit(OPAQUE).await,
            Err(AuthError::InvalidToken)
        ));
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
