# EscrowNote — private escrow note for Miden

Built by Joshua. Testnet only. No real funds.

A payer locks tokens in a **private note** with a custom MASM note script.
The freelancer (named recipient) can claim only at/after a release block
height **and** only by proving knowledge of a release secret the payer hands
over when the work is accepted. The payer (named sender) can refund only
at/after a later reclaim block height, no secret needed. Nobody else can
consume the note.

## Why this is not P2IDE

Miden's standard P2IDE note already does timelock + sender reclaim
(`crates/miden-standards/asm/standards/notes/p2ide.masm` in
0xMiden/protocol v0.19.0). Its limits, read from source:

- The timelock gates **both** paths, and after it the recipient can consume
  with no further condition — there is no "release" act by the payer.
- After the reclaim height, recipient and sender race; first consumption wins.

EscrowNote adds the missing release act: a secret commitment in note storage.
Claiming requires the secret preimage, supplied as note args
(`NoteArgs = Poseidon2.hashElements(secret)`) plus an advice-map entry
`{ hashElements(secret) : secret }`. The script pipes the preimage to memory
(`mem::pipe_preimage_to_memory` re-hashes it), so knowing the commitment —
visible to anyone who knows the private note details — is not enough.
MockChain test "commitment without secret fails" proves this.

## Design

Note storage (12 felts):

| Index | Field |
|---|---|
| 0–1 | recipient account ID suffix, prefix |
| 2–3 | sender account ID suffix, prefix |
| 4 | release height (0 = claimable once secret known) |
| 5 | reclaim height (must be > release height) |
| 6–7 | reserved zero (word-aligns the commitment) |
| 8–11 | secret commitment word felts (`Word.toFelts()` order) |

Secret: 8 random felts (2 words), generated off-chain, never published.
Commitment: `Poseidon2.hashElements(secret)`.

Consumption rules (enforced in `notes/escrow.masm`):

1. Entry: pipe the note-args preimage from the advice map. This must happen
   **before** loading note storage — loading storage consumes advice inputs
   and a later `adv.push_mapval` for a custom entry fails with "advice stack
   read failed" (verified on MockChain, SDK 0.19.2; the official custom-note
   test also pipes args first). Every consumption therefore supplies an
   8-felt preimage: the real secret for claim, an arbitrary dummy for refund.
2. Recipient path: block height ≥ release height, args commitment equals the
   storage commitment, then assets move to the recipient's vault.
3. Sender path: block height ≥ reclaim height, assets move back to sender.
4. Any other account: always fails.

Race note: after the reclaim height both paths are open; first consumption
nullifies the note. Set reclaim well after the expected delivery date.
Privacy: private note + private Falcon512 accounts hide amount, recipient
and storage from observers; metadata (sender, tag) stays public, and the
note-transport service can read notes it delivers (docs.miden.xyz/llms.txt).

## Versions (verified 2026-12-22)

- Public testnet node **0.18.4** runs protocol **0.19**; docs require a
  **v0.19 client** to sync past the validator quorum change
  (https://docs.miden.xyz/builder/tools/network).
- Pinned: `@miden-sdk/miden-sdk@0.19.2` (npm latest 2026-12-16),
  `@miden-sdk/vite-plugin@0.19.2`. Protocol source read at tag `v0.19.0`
  (VM crates 0.36). Docs stable is 0.19 (https://docs.miden.xyz/llms.txt).
- Rust contract route lags: installation docs pin compiler channel 0.17.0 /
  guest SDK 0.15.0 templates against a 0.19 client
  (https://docs.miden.xyz/builder/get-started/setup/installation), so this
  project authors the note script in **MASM directly** and compiles it with
  the Web SDK's `compile.noteScript` — no Rust toolchain needed.
- Node napi client speaks native gRPC, which cannot traverse this machine's
  egress proxy (`InvalidContentType` from rpc.testnet.miden.io). The browser
  WASM client speaks gRPC-Web over HTTPS and can, so the testnet run drives
  headless Chromium + Vite (`scripts/run-browser.mjs`, `src/browser-main.mjs`).
  Local proving in both cases.

## Run it

```bash
npm install
npm run compile   # compile notes/escrow.masm, print script root
npm test          # MockChain tests (7 cases, no network)
# testnet (browser route):
npx vite --port 5199 &
PLAYWRIGHT_BROWSERS_PATH=$PWD/.browsers node scripts/run-browser.mjs
```

Script root (SDK 0.19.2): `0xe37ee984e34b21a0a15036d128b5b8e88ae42bbb24e4decc7de8b55fb0620ccb`

## Tests (MockChain, all passing 2026-12-22)

- happy claim (recipient + secret at/after release, balance +amount)
- wrong secret fails
- commitment without secret fails (bogus advice preimage)
- early claim fails; claim after release succeeds
- stranger cannot claim even with the secret
- early refund fails; refund after reclaim succeeds
- recipient/stranger cannot refund

## Testnet activity

See `TESTNET.md` for account IDs, note IDs, tx hashes and Midenscan links.
Throwaway testnet-only accounts; keys in `.testnet/` (gitignored), never
printed, never reuse for mainnet.

## Risks / unknowns

- Midenscan contract verification targets deployed account contracts; a note
  script's footprint is its script root + committed create/consume txs.
  Publishing the MASM + root (this repo) is the verification story; whether
  Midenscan indexes custom note scripts by root is unconfirmed.
- Note transport can read private notes it delivers; for real use deliver
  note details out-of-band instead.
- Secret handling is the product: lose it and only the refund path remains;
  leak it and the recipient can claim from the release height.
- Pre-1.0 protocol: script root and APIs may change between minor versions.

## Sources

- https://docs.miden.xyz/builder/tools/network
- https://docs.miden.xyz/builder/get-started/setup/installation
- https://docs.miden.xyz/builder/smart-contracts/notes/introduction
- https://github.com/0xMiden/protocol (tag v0.19.0: p2ide.masm, note_reclaim.masm)
- https://github.com/0xMiden/web-sdk (tag v0.19.2: compile.noteScript,
  custom-note + advice-map test in new_transactions_send_and_custom.test.ts)
- https://status.testnet.miden.io (v0.18.4, healthy, checked 2026-12-22)
