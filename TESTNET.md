# EscrowNote — Miden testnet deployment record

Date: 2026-12-22. Network: Miden public testnet (node v0.18.4, protocol 0.19),
client `@miden-sdk/miden-sdk@0.19.2` (WASM, remote testnet prover).
All accounts are throwaway testnet-only private Falcon512 wallets.
No real money was used; amounts are testnet faucet tokens.

## Note script

- Script root: `0xe37ee984e34b21a0a15036d128b5b8e88ae42bbb24e4decc7de8b55fb0620ccb`
- Source: `notes/escrow.masm` (see README.md for design).
- A note script has no separate on-chain "deploy" transaction on Miden:
  the script is committed in each note that uses it. The create/claim/refund
  transactions below are the on-chain footprint.

## Accounts

- Payer: `0xfa4efd3b2bd1640169e27d3cb2be60`
  https://testnet.midenscan.com/account/0xfa4efd3b2bd1640169e27d3cb2be60
- Recipient: `0x774ed0b7c373a40166468beadc4902`
  https://testnet.midenscan.com/account/0x774ed0b7c373a40166468beadc4902
- Fee faucet: `0x4cbdcaffe75f0a317482224dae6436` (both accounts funded with
  ~100 test tokens from the public faucet; recipient funding tx below,
  payer funding note `0x6c31bbdaebf98a36313b851c3fd819f4e267da47c16a53c713a324dd3dc94deb`
  consumed after an expired first attempt).

## Transactions (all committed on testnet)

| Step | Tx | Height |
| --- | --- | --- |
| Recipient faucet funding consume | https://testnet.midenscan.com/tx/0x03deaf5ada8269851720d0a4e60528738e7ce7347509d96f72e27294bca37a2c | — |
| Private P2ID transfer payer→recipient (500 base units) | https://testnet.midenscan.com/tx/0x8d4967cec16ca757bcc0c0e9241cca38fed79adc34123625765f332614e9ae55 | 2211438 |
| Recipient consumes private transfer | https://testnet.midenscan.com/tx/0x7307629799b92f0e1d54e814d56cb0ac1d5cc97cf6e117e4996dfda3dab099e4 | 2211442 |
| Escrow claim note created (1,000 base units) | https://testnet.midenscan.com/tx/0x0c65bca9ad61ada81a254d214616da3ba093225bcda04c51d8235a8329185a31 | 2211454 |
| Recipient claims escrow with release secret | https://testnet.midenscan.com/tx/0x63aca887ffa5696b42d3b309af7b94eddf6633f2438598cb747df66250298625 | 2211459 |
| Escrow refund note created (1,000 base units) | https://testnet.midenscan.com/tx/0x1148ad2529e8a519e21cac07e594a485efa95242f0a497827c81094fb440dd9b | 2211463 |
| Payer refunds escrow after reclaim height | https://testnet.midenscan.com/tx/0x78edfdb457cc47a544aa014f082e5bbd807e97da14c73d2d14d017bae9eacdfc | 2211467 |

## Notes

- Private transfer note: `0x8901e5150db468a347e1d99acf1d6cfcb8e3251e3ae01b7e451b937b9e36f975`
  https://testnet.midenscan.com/note/0x8901e5150db468a347e1d99acf1d6cfcb8e3251e3ae01b7e451b937b9e36f975
- Escrow claim note: `0xa99a86d53186ed6b65f77a3b21498f580c1bc9493334a7bd9c9bb297a38fa734`
  (release height 2211450, reclaim height 2311450; claimed by recipient,
  balance delta +881 base units after fees)
  https://testnet.midenscan.com/note/0xa99a86d53186ed6b65f77a3b21498f580c1bc9493334a7bd9c9bb297a38fa734
- Escrow refund note: `0x4fb38336946806753795bffec695faf478acfc9dc4afa9b8db89bd83c4e93b18`
  (reclaim height 2211462; refunded to payer, balance delta +881 after fees)
  https://testnet.midenscan.com/note/0x4fb38336946806753795bffec695faf478acfc9dc4afa9b8db89bd83c4e93b18

## How it was run

`scripts/run-browser.mjs` drives the WASM client in headless Chromium
(`src/browser-main.mjs`); the Vite dev server (`vite.config.mjs`) forwards
gRPC-Web traffic to rpc/transport/faucet and HTTP/2 to the remote prover,
because this machine's egress proxy blocks Chromium CONNECT and native gRPC.
Local MockChain tests: `npm test` (7/7 passing).
