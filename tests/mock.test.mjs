import { test, before } from "node:test";
import assert from "node:assert/strict";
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

let client, payer, recipient, stranger, faucet, script;
const AMOUNT = 100n;

async function advance(n = 1) {
  for (let i = 0; i < n; i++) await client.proveBlock();
  await client.sync();
}
async function height() {
  return Number(await client.getSyncHeight());
}
async function balance(account) {
  return BigInt(await client.accounts.getBalance(account.id(), faucet.id()));
}
async function makeEscrow({ releaseIn = 0, reclaimIn = 50 } = {}) {
  const h = await height();
  const secret = generateSecret();
  const note = buildEscrowNote({
    script,
    senderId: payer.id(),
    recipientId: recipient.id(),
    tokenId: faucet.id(),
    amount: AMOUNT,
    releaseHeight: h + releaseIn,
    reclaimHeight: h + reclaimIn,
    secret,
  });
  await client.transactions.submit(payer.id(), createEscrowRequest(note));
  await advance();
  return { note, secret };
}
async function expectFail(promise, label) {
  await assert.rejects(promise, undefined, label);
}

before(async () => {
  client = await sdk.MidenClient.createMock();
  const wallet = () =>
    client.accounts.create({ storage: "private", auth: "falcon" });
  payer = await wallet();
  recipient = await wallet();
  stranger = await wallet();
  faucet = await client.accounts.create({
    type: "FungibleFaucet",
    symbol: "ESC",
    decimals: 6,
    maxSupply: 10_000_000,
    storage: "private",
    auth: "falcon",
  });
  script = await compileEscrowScript(client);
  console.log("script root", script.root().toHex());
  await client.transactions.mint({
    account: faucet.id(),
    to: payer.id(),
    amount: 100_000,
    type: "private",
  });
  await advance();
  await client.transactions.consumeAll({ account: payer.id() });
  await advance();
  assert.ok((await balance(payer)) >= 100_000n - 1000n, "payer funded");
});

test("happy claim: recipient + secret at/after release", async () => {
  const { note, secret } = await makeEscrow();
  const beforeBal = await balance(recipient);
  await client.transactions.submit(recipient.id(), claimRequest(note, secret));
  await advance();
  assert.equal(await balance(recipient), beforeBal + AMOUNT);
});

test("wrong secret fails", async () => {
  const { note } = await makeEscrow();
  await expectFail(
    client.transactions.submit(recipient.id(), claimRequest(note, generateSecret())),
    "wrong secret must fail"
  );
});

test("commitment without secret fails (advice preimage required)", async () => {
  const { note, secret } = await makeEscrow();
  // Attacker knows note details incl. commitment, passes it as args but
  // supplies a bogus advice preimage under that key.
  const { secretCommitment } = await import("../src/escrow.mjs");
  const commitment = secretCommitment(secret);
  const adviceMap = new sdk.AdviceMap();
  adviceMap.insert(secretCommitment(secret), new sdk.FeltArray(generateSecret().map((v) => new sdk.Felt(v))));
  const req = new sdk.TransactionRequestBuilder()
    .withInputNotes(new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note, commitment)]))
    .extendAdviceMap(adviceMap)
    .build();
  await expectFail(
    client.transactions.submit(recipient.id(), req),
    "commitment-only claim must fail"
  );
});

test("early claim fails, claim after release succeeds", async () => {
  const { note, secret } = await makeEscrow({ releaseIn: 5, reclaimIn: 100 });
  await expectFail(
    client.transactions.submit(recipient.id(), claimRequest(note, secret)),
    "early claim must fail"
  );
  await advance(6);
  const beforeBal = await balance(recipient);
  await client.transactions.submit(recipient.id(), claimRequest(note, secret));
  await advance();
  assert.equal(await balance(recipient), beforeBal + AMOUNT);
});

test("stranger cannot claim even with secret", async () => {
  const { note, secret } = await makeEscrow();
  await expectFail(
    client.transactions.submit(stranger.id(), claimRequest(note, secret)),
    "stranger claim must fail"
  );
});

test("early refund fails, refund after reclaim succeeds", async () => {
  const { note } = await makeEscrow({ releaseIn: 0, reclaimIn: 5 });
  await expectFail(
    client.transactions.submit(payer.id(), refundRequest(note)),
    "early refund must fail"
  );
  await advance(6);
  const beforeBal = await balance(payer);
  await client.transactions.submit(payer.id(), refundRequest(note));
  await advance();
  assert.equal(await balance(payer), beforeBal + AMOUNT);
});

test("recipient cannot refund, stranger cannot refund", async () => {
  const { note } = await makeEscrow({ releaseIn: 0, reclaimIn: 2 });
  await advance(3);
  await expectFail(
    client.transactions.submit(recipient.id(), refundRequest(note)),
    "recipient refund must fail"
  );
  await expectFail(
    client.transactions.submit(stranger.id(), refundRequest(note)),
    "stranger refund must fail"
  );
});
