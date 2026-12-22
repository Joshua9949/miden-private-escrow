// Free TESTNET run for EscrowNote. Throwaway accounts only — never reuse
// for mainnet. State (public ids/txs only) in .testnet/state.json; the
// escrow release secret for the in-flight claim note in .testnet/secret.json
// (mode 600, never printed). Keystore lives in .testnet/keystore/.
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import * as sdk from "@miden-sdk/miden-sdk";
import {
  compileEscrowScript,
  buildEscrowNote,
  createEscrowRequest,
  claimRequest,
  refundRequest,
  generateSecret,
  initEscrowSdk,
} from "../src/escrow.mjs";
initEscrowSdk(sdk);

const dir = new URL("../.testnet/", import.meta.url);
mkdirSync(dir, { recursive: true });
const statePath = new URL("state.json", dir);
const secretPath = new URL("secret.json", dir);
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : { txs: {} };
const save = () => writeFileSync(statePath, JSON.stringify(state, null, 2));
const log = (...a) => console.log(new Date().toISOString(), ...a);

const client = await sdk.MidenClient.create({
  rpcUrl: process.env.MIDEN_RPC ?? "testnet",
  noteTransportUrl: process.env.MIDEN_TRANSPORT ?? "https://transport.testnet.miden.io",
  proverUrl: process.env.MIDEN_PROVER ?? "local",
  storeName: new URL("store.db", dir).pathname,
  autoSync: false,
});
await client.sync();
log("sync height", String(await client.getSyncHeight()));
const feeFaucet = await client.feeFaucetId();
state.feeFaucetId = String(feeFaucet);
log("fee faucet", state.feeFaucetId);
save();

async function ensureWallet(name) {
  if (state[name]) {
    log(name, "exists", state[name]);
    return state[name];
  }
  const account = await client.accounts.create({
    storage: "private",
    auth: "falcon",
  });
  state[name] = account.id().toString();
  save();
  log(name, "created (private, Falcon512)", state[name]);
  log(name, "isAllowed", await client.accounts.isAllowed(state[name]));
  return state[name];
}

const payerId = await ensureWallet("payer");
const recipientId = await ensureWallet("recipient");

async function balance(id) {
  return BigInt(await client.accounts.getBalance(id, state.feeFaucetId));
}
async function fund(name, id) {
  const bal = await balance(id).catch(() => 0n);
  log(name, "fee-token balance", bal.toString());
  if (bal >= 1_000_000n) return;
  log(name, "funding from testnet faucet…");
  const receipt = await client.accounts.fundAccount(id, { timeoutMs: 240_000 });
  log(name, "funded", JSON.stringify(receipt, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
  state.txs[`fund_${name}`] = receipt?.consumptionTxId ?? receipt?.transactionId ?? null;
  save();
  await client.sync();
  log(name, "balance after fund", (await balance(id)).toString());
}
await fund("payer", payerId);
await fund("recipient", recipientId);

const script = await compileEscrowScript(client);
state.scriptRoot = script.root().toHex();
log("escrow script root", state.scriptRoot);
save();

const payer = sdk.AccountId.fromHex(payerId);
const recipient = sdk.AccountId.fromHex(recipientId);
const token = sdk.AccountId.fromHex(state.feeFaucetId);
const AMOUNT = 1000n; // 0.001 USDCx (6 decimals), test asset

async function waitTx(label, txId) {
  const hex = typeof txId === "string" ? txId : txId.toHex();
  state.txs[label] = hex;
  save();
  log(label, "tx", hex, "waiting…");
  await client.transactions.waitFor(hex, { timeout: 240_000 });
  await client.sync();
  log(label, "committed, height", String(await client.getSyncHeight()));
  return hex;
}

// 1) Private P2ID transfer payer -> recipient (private account + private note)
if (!state.txs.private_transfer) {
  const { txId, note } = await client.transactions.send({
    account: payerId,
    to: recipientId,
    token: state.feeFaucetId,
    amount: 500,
    type: "private",
    returnNote: true,
  });
  state.privateTransferNoteId = note.id().toString();
  save();
  await waitTx("private_transfer", txId);
  // Deliver the private note details via note transport, then consume.
  try {
    await client.notes.sendPrivateOutput({
      noteId: state.privateTransferNoteId,
      to: sdk.Address.fromAccountId(recipient, "BasicWallet"),
    });
    log("private note delivered via transport");
  } catch (e) {
    log("transport delivery failed (same client already knows note):", e.message);
  }
  await client.sync();
  const consume = await client.transactions.consume({
    account: recipientId,
    notes: [note],
  });
  await waitTx("private_transfer_consume", consume.txId);
}

// 2) Escrow claim note: release now, reclaim far future; recipient claims with secret
if (!state.txs.escrow_claim) {
  const h = Number(await client.getSyncHeight());
  const secret = generateSecret();
  writeFileSync(secretPath, JSON.stringify(secret.map(String)), { mode: 0o600 });
  chmodSync(secretPath, 0o600);
  const note = buildEscrowNote({
    script,
    senderId: payer,
    recipientId: recipient,
    tokenId: token,
    amount: AMOUNT,
    releaseHeight: h,
    reclaimHeight: h + 100_000,
    secret,
  });
  state.escrowClaimNoteId = note.id().toString();
  state.escrowClaimRelease = h;
  state.escrowClaimReclaim = h + 100_000;
  save();
  const created = await client.transactions.submit(payerId, createEscrowRequest(note));
  await waitTx("escrow_claim_create", created.txId);
  try {
    await client.notes.sendPrivateOutput({
      noteId: state.escrowClaimNoteId,
      to: sdk.Address.fromAccountId(recipient, "BasicWallet"),
    });
    log("escrow note delivered via transport");
  } catch (e) {
    log("transport delivery failed (same client already knows note):", e.message);
  }
  await client.sync();
  const beforeBal = await balance(recipientId);
  const claimed = await client.transactions.submit(
    recipientId,
    claimRequest(note, secret)
  );
  await waitTx("escrow_claim", claimed.txId);
  log("recipient balance delta (minus fees):", (await balance(recipientId) - beforeBal).toString());
}

// 3) Escrow refund note: reclaim soon; payer refunds after reclaim height
if (!state.txs.escrow_refund) {
  const h = Number(await client.getSyncHeight());
  const secret = generateSecret(); // never shared; refund needs no secret
  const reclaim = h + 3;
  const note = buildEscrowNote({
    script,
    senderId: payer,
    recipientId: recipient,
    tokenId: token,
    amount: AMOUNT,
    releaseHeight: h,
    reclaimHeight: reclaim,
    secret,
  });
  state.escrowRefundNoteId = note.id().toString();
  state.escrowRefundReclaim = reclaim;
  save();
  const created = await client.transactions.submit(payerId, createEscrowRequest(note));
  await waitTx("escrow_refund_create", created.txId);
  // Wait until reclaim height is reached (block time ~3s)
  while (Number(await client.getSyncHeight()) < reclaim) {
    await new Promise((r) => setTimeout(r, 5000));
    await client.syncChain();
    log("waiting for reclaim height", reclaim, "at", String(await client.getSyncHeight()));
  }
  const beforeBal = await balance(payerId);
  const refunded = await client.transactions.submit(payerId, refundRequest(note));
  await waitTx("escrow_refund", refunded.txId);
  log("payer balance delta (minus fees):", (await balance(payerId) - beforeBal).toString());
}

log("DONE", JSON.stringify(state, null, 2));
