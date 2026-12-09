FROM rust:1-slim-bookworm AS builder
WORKDIR /app

# Build from the workspace root so the API can import the shared crate.
COPY Cargo.toml Cargo.lock ./
COPY apps ./apps
COPY crates ./crates
RUN cargo build --locked --release -p htp-api

# Distroless: glibc, libgcc and CA certificates only (all the binary links,
# see `ldd`). No shell or package manager, so no unused Debian packages to
# carry CVEs. Same Debian 12 glibc as the builder. Pinned by digest; bump it
# deliberately: skopeo inspect docker://gcr.io/distroless/cc-debian12:nonroot
FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f AS runtime
COPY --from=builder /app/target/release/htp-api /usr/local/bin/htp-api
ENV BIND_ADDR=0.0.0.0:3000
USER 10001:10001
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/htp-api"]
