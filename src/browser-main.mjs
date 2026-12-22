// Browser (gRPC-Web) testnet runner. The Node napi client speaks native
// gRPC, which cannot traverse this machine's egress proxy; the WASM client
// speaks gRPC-Web over HTTPS, which can. Throwaway testnet accounts only.
import * as sdk from "@miden-sdk/miden-sdk/mt";
import escrowMasm from "../notes/escrow.masm?raw";
import {
  compileEscrowScript,
  buildEscrowNote,
  createEscrowRequest,
  claimRequest,
  refundRequest,
  generateSecret,
  initEscrowSdk,
} from "./escrow.mjs";
initEscrowSdk(sdk);

const logEl = document.getElementById("log");
const log = (...a) => {
  const line = a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  logEl.textContent += line + "\n";
  console.log(line);
};
const state = JSON.parse(localStorage.getItem("escrow-state") ?? '{"txs":{}}');
const save = () => localStorage.setItem("escrow-state", JSON.stringify(state));
window.__state = state;

async function main() {
  const client = await sdk.MidenClient.create({
    rpcUrl: "http://127.0.0.1:5199",
    noteTransportUrl: "http://127.0.0.1:5199",
    proverUrl: "http://127.0.0.1:5199", // remote testnet prover via vite h2 proxy; local proving exceeds tx expiry on this CPU
    storeName: "escrow-testnet-v1",
    autoSync: false,
  });
  await client.sync();
  log("sync height", String(await client.getSyncHeight()));
  state.feeFaucetId = String(await client.feeFaucetId());
  log("fee faucet", state.feeFaucetId);
  save();

  async function ensureWallet(name) {
    if (state[name]) { log(name, "exists", state[name]); return state[name]; }
    const account = await client.accounts.create({ storage: "private", auth: "falcon" });
    state[name] = account.id().toString();
    save();
    log(name, "created (private, Falcon512)", state[name]);
    log(name, "isAllowed", String(await client.accounts.isAllowed(state[name])));
    return state[name];
  }
  const payerId = await ensureWallet("payer");
  const recipientId = await ensureWallet("recipient");
  const balance = async (id) =>
    BigInt(await client.accounts.getBalance(id, state.feeFaucetId));

  async function fund(name, id) {
    let bal = await balance(id).catch(() => 0n);
    log(name, "fee-token balance", bal.toString());
    if (bal >= 1_000_000n) return;
    // Consume any already-delivered funding note before asking faucet again.
    await client.sync();
    const avail = await client.notes.listAvailable({ account: id }).catch(() => []);
    if (avail.length) {
      log(name, "consuming", avail.length, "available note(s) first");
      const c = await client.transactions.consumeAll({ account: id });
      if (c.txId) await client.transactions.waitFor(c.txId.toHex(), { timeout: 240_000 });
      await client.sync();
      bal = await balance(id).catch(() => 0n);
      log(name, "balance after consuming available", bal.toString());
      if (bal >= 1_000_000n) return;
    }
    log(name, "funding from testnet faucet…");
    const receipt = await client.accounts.fundAccount(id, { timeoutMs: 240_000, faucetUrl: "http://127.0.0.1:5199/__faucet", network: "testnet" });
    log(name, "funded", JSON.stringify(receipt, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    state.txs[`fund_${name}`] = receipt?.consumptionTxId ?? receipt?.transactionId ?? null;
    save();
    await client.sync();
    log(name, "balance after fund", (await balance(id)).toString());
  }
  await fund("payer", payerId);
  await fund("recipient", recipientId);

  const script = await compileEscrowScript(client, escrowMasm);
  state.scriptRoot = script.root().toHex();
  log("escrow script root", state.scriptRoot);
  save();

  const payer = sdk.AccountId.fromHex(payerId);
  const recipient = sdk.AccountId.fromHex(recipientId);
  const token = sdk.AccountId.fromHex(state.feeFaucetId);
  const AMOUNT = 1000n;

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

  if (!state.txs.private_transfer) {
    const { txId, note } = await client.transactions.send({
      account: payerId, to: recipientId, token: state.feeFaucetId,
      amount: 500, type: "private", returnNote: true,
    });
    state.privateTransferNoteId = note.id().toString();
    save();
    await waitTx("private_transfer", txId);
    try {
      await client.notes.sendPrivateOutput({
        noteId: state.privateTransferNoteId,
        to: sdk.Address.fromAccountId(recipient, "BasicWallet"),
      });
      log("private note delivered via transport");
    } catch (e) { log("transport delivery failed:", e.message); }
    await client.sync();
    const consume = await client.transactions.consume({ account: recipientId, notes: [note] });
    await waitTx("private_transfer_consume", consume.txId);
  }

  if (!state.txs.escrow_claim) {
    const h = Number(await client.getSyncHeight());
    const secret = generateSecret();
    localStorage.setItem("escrow-claim-secret", JSON.stringify(secret.map(String)));
    const note = buildEscrowNote({
      script, senderId: payer, recipientId: recipient, tokenId: token,
      amount: AMOUNT, releaseHeight: h, reclaimHeight: h + 100_000, secret,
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
    } catch (e) { log("transport delivery failed:", e.message); }
    await client.sync();
    const beforeBal = await balance(recipientId);
    const claimed = await client.transactions.submit(recipientId, claimRequest(note, secret));
    await waitTx("escrow_claim", claimed.txId);
    log("recipient balance delta (minus fees):", (await balance(recipientId) - beforeBal).toString());
  }

  if (!state.txs.escrow_refund) {
    const h = Number(await client.getSyncHeight());
    const reclaim = h + 3;
    const note = buildEscrowNote({
      script, senderId: payer, recipientId: recipient, tokenId: token,
      amount: AMOUNT, releaseHeight: h, reclaimHeight: reclaim,
      secret: generateSecret(),
    });
    state.escrowRefundNoteId = note.id().toString();
    state.escrowRefundReclaim = reclaim;
    save();
    const created = await client.transactions.submit(payerId, createEscrowRequest(note));
    await waitTx("escrow_refund_create", created.txId);
    while (Number(await client.getSyncHeight()) < reclaim) {
      await new Promise((r) => setTimeout(r, 5000));
      await client.syncChain();
      log("waiting for reclaim", reclaim, "at", String(await client.getSyncHeight()));
    }
    const beforeBal = await balance(payerId);
    const refunded = await client.transactions.submit(payerId, refundRequest(note));
    await waitTx("escrow_refund", refunded.txId);
    log("payer balance delta (minus fees):", (await balance(payerId) - beforeBal).toString());
  }

  log("DONE");
  window.__done = state;
}

main().catch((e) => {
  log("ERROR", e?.stack ?? e?.message ?? String(e));
  window.__error = String(e?.stack ?? e);
});
