# One Sicara signer: a co-signer or lender runs this on their own machine.
FROM rust:1.95-bookworm AS native
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends clang pkg-config protobuf-compiler
COPY crates/sicara-native ./native
RUN cargo build --locked --release --features live-runner --manifest-path native/Cargo.toml --target-dir /build/target

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-server openssh-client ca-certificates python3 procps \
 && useradd --create-home --shell /bin/bash signer && mkdir -p /run/sshd
WORKDIR /app
COPY docker/participant/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY cli ./cli
COPY packages ./packages
COPY --from=native /build/target/release/sicara-native ./.local/native-target/release/sicara-native
RUN mkdir -p .local/companion && chown -R signer:signer /app/.local && chmod 700 /app/.local/companion
# Password login stays off: only keys a participant installs can open a tunnel.
RUN printf 'PasswordAuthentication no\nPermitRootLogin no\nAllowTcpForwarding yes\nGatewayPorts no\nClientAliveInterval 30\n' > /etc/ssh/sshd_config.d/sicara.conf
EXPOSE 22
CMD ["sh","-c","ssh-keygen -A && exec /usr/sbin/sshd -D -e"]
