# The background functions as one image. Each container runs one function:
#   args: ["google-sync/index.ts"]
# and listens on the address in DENO_SERVE_ADDRESS. No remote imports, so the
# image needs no network at start. Build from the repository root:
#   podman build -f supabase/functions/Dockerfile -t htp-functions supabase/functions
FROM docker.io/denoland/deno:2.9.7
WORKDIR /functions
COPY . .
RUN find . -name '*_test.ts' -delete && rm -f Dockerfile form-verify/browser_fixture.ts \
 && for f in */index.ts; do deno cache --no-check "$f"; done
USER 10001:10001
ENV DENO_NO_UPDATE_CHECK=1
ENTRYPOINT ["deno", "run", "--no-check", "--cached-only", "--allow-net", "--allow-env"]
