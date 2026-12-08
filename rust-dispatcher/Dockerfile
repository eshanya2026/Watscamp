FROM rust:1.89-slim-bookworm AS builder
WORKDIR /app/rust-dispatcher

COPY rust-dispatcher/Cargo.toml rust-dispatcher/Cargo.lock* ./
COPY rust-dispatcher/src ./src
RUN cargo build --release

FROM debian:bookworm-slim AS runner
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app/rust-dispatcher

COPY --from=builder /app/rust-dispatcher/target/release/watscamp-dispatcher /usr/local/bin/watscamp-dispatcher
COPY shared /app/shared

EXPOSE 4010
CMD ["watscamp-dispatcher"]

