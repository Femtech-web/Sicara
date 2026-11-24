# Running a Sicara signer

Sicara lends against shielded ZEC. Each loan's collateral is controlled by three key holders: the borrower, a co-signer and a lender. Any two can sign. This test needs three different people, so that no one person can move the collateral alone.

**This is a test with valueless assets:** Zcash testnet and Sepolia only. It is not audited. Don't use a key or wallet that holds real money.

Plan for about 90 minutes with all three people online. Your computer has to stay on and connected during that time.

## If you run the co-signer or lender

You need:

- Docker
- A free [Tatum](https://tatum.io) API key, your own rather than a shared one
- Outbound internet access. Your signer reads Zcash blocks from zec.rocks and Tatum, Sepolia for the loan, and Base Sepolia for Seam's proof-of-work relay. Set `SICARA_ZCASH_RELAY_RPC` to use your own Base Sepolia endpoint
- A way for the others to reach your SSH port. Use a small rented server, or put all three machines on one private network such as Tailscale. A home connection without port forwarding won't work on its own
- The kit, `sicara-signer-kit.tar.gz`, which the borrower sends you. You can read everything in it

### 1. Build and start

Replace `ROLE` with `cosigner` or `lender`, and pick an SSH port.

```sh
mkdir sicara && tar -xzf sicara-signer-kit.tar.gz -C sicara && cd sicara
docker build -f docker/participant/Dockerfile -t sicara-signer .

docker run -d --name sicara-signer --hostname ROLE \
  -e SICARA_TATUM_API_KEY=YOUR_TATUM_KEY \
  -p 2222:22 -v sicara-vault:/app/.local/companion sicara-signer
```

The first build compiles Rust and takes several minutes. Later steps use this shortcut:

```sh
alias signer='docker exec -it -u signer -w /app sicara-signer'
```

### 2. Allow the others in

```sh
signer sh -c 'mkdir -p -m 700 ~/.ssh'
signer sh -c 'umask 077; echo https://ethereum-sepolia-rpc.publicnode.com > ~/rpc-url'
```

Add each public key the others send you, one line each:

```sh
signer sh -c 'umask 077; echo "THEIR PUBLIC KEY" >> ~/.ssh/authorized_keys'
```

**The co-signer also creates a key** and sends the public part to the lender:

```sh
signer sh -c 'ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/peer; cat ~/.ssh/peer.pub'
```

### 3. Create your vault

Choose a password only you know. Nobody else needs it, and nobody can recover it for you.

```sh
signer node --import tsx cli/companion.ts setup sicara
signer node --import tsx cli/companion.ts backup /app/.local/companion/sicara-backup.vault sicara
```

### 4. Connect

The borrower opens connections to both signers. **The co-signer also opens one to the lender**, leaving it running in its own terminal:

```sh
signer ssh -N -o ServerAliveInterval=15 -o StrictHostKeyChecking=accept-new -p LENDER_SSH_PORT -i /home/signer/.ssh/peer \
  -L 43245:127.0.0.1:43245 -L 43251:127.0.0.1:43251 \
  -R 43243:127.0.0.1:43243 -R 43249:127.0.0.1:43249 \
  signer@LENDER_ADDRESS
```

### 5. Join the loan

The borrower sends an invite. It only opens the setup mailbox and is not a key.

```sh
signer node --import tsx cli/join.ts sicara ROLE INVITE
```

It shows a code. **Compare it with the other two people on a call, and type `SAME` only if all three match.** A different code could mean someone is interfering.

### 6. Run your signer

Leave this running until the borrower says the loan has finished. `LOAN` is in the output of step 5.

```sh
signer node --import tsx cli/participant.ts sicara \
  /app/.local/companion/sicara/loans/LOAN/participant.json --rpc-file /home/signer/rpc-url
```

If it stops, run the same command again. Your signer checks each request against the chain itself and refuses anything that doesn't match. The first check can take a few minutes.

### 7. Sign your statement

```sh
signer node --import tsx cli/attest.ts sign sicara "Your name" "A name for your machine"
```

Send the one line it prints to the borrower. It says you run this signer, and it isn't secret. Only sign it if it's true.

### Never share

Your vault password, your backup file, or anything from `/app/.local/companion`.

### When it's over

```sh
docker rm -f sicara-signer && docker volume rm sicara-vault
```

## If you are the borrower

You need this repository, built with its native binary, plus `.env` and `contracts/.env`, a Tatum key, two browser wallet accounts with a little Sepolia ETH, and 0.2113 test ZEC.

Send each signer `docker/make-operator-kit.sh`'s output and this guide. Your machine also holds the market operator key, which deploys the market and mints valueless test tokens. That is a known limit of this test.

### 1. Vault and SSH key

```sh
pnpm private:companion setup PROFILE
pnpm private:companion backup /absolute/path/backup.vault PROFILE
```

Send your SSH public key to both signers.

### 2. Start the mailbox and connect

In separate terminals:

```sh
pnpm private:relay

ssh -N -o ServerAliveInterval=15 -p COSIGNER_SSH_PORT \
  -L 43222:127.0.0.1:43222 -L 43225:127.0.0.1:43225 -L 43242:127.0.0.1:43242 -L 43248:127.0.0.1:43248 \
  -R 43240:127.0.0.1:43240 -R 43246:127.0.0.1:43246 -R 43300:127.0.0.1:43300 \
  signer@COSIGNER_ADDRESS

ssh -N -o ServerAliveInterval=15 -p LENDER_SSH_PORT \
  -L 43223:127.0.0.1:43223 -L 43226:127.0.0.1:43226 -L 43244:127.0.0.1:43244 -L 43250:127.0.0.1:43250 \
  -R 43241:127.0.0.1:43241 -R 43247:127.0.0.1:43247 -R 43300:127.0.0.1:43300 \
  signer@LENDER_ADDRESS
```

Send everyone the invite the mailbox prints.

### 3. Join and run

Join, and compare the code on a call. Once the others are running their signers, start yours and the loan service:

```sh
pnpm private:join PROFILE client INVITE
pnpm private:participant PROFILE .local/companion/PROFILE/loans/LOAN/participant.json --rpc-file /absolute/path/rpc-url
pnpm private:run start PROFILE --acceptance-test
pnpm dev
```

### 4. Run the loan

Open <http://127.0.0.1:3000> and use one wallet account as the borrower and the other as the lender. Send the funding address 0.2113 test ZEC, then go through the whole loan, **borrowing the maximum, 10.29 cUSDC**. Repay, confirm zero debt, return the ZEC and withdraw as the lender.

Do this soon after joining. A signer checks the note's history from when it joined, at about one block a second, so waiting makes that check slower.

### 5. Record the result

Collect the two statements, sign your own, and record all three:

```sh
pnpm private:attest sign PROFILE "Your name" "Your machine" > client.json
pnpm private:attest collect PROFILE client.json cosigner.json lender.json
pnpm private:readiness
```

The check rejects statements that name the same person or host twice, or that come from a different loan than the one run. A statement records a claim, so it can't prove who really holds a key. That is why these should be real, separate people.

### 6. Open testnet deposits

Only if every line says `PASS`, and only as a deliberate choice:

```sh
SICARA_ENABLE_PUBLIC_INTAKE=true pnpm private:run start PROFILE
```

This opens testnet ZEC only. It isn't an audit or mainnet readiness.
