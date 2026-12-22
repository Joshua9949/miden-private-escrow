// SDK instance is injected by the caller: Node entry in tests/scripts,
// multithreaded WASM entry in the browser. Mixing instances breaks
// wasm-bindgen type checks, so there is exactly one per process/page.
let sdk = null;
export function initEscrowSdk(instance) {
  sdk = instance;
}

// In Node, load the MASM from disk; in the browser the caller passes the
// source (e.g. via Vite ?raw import) to compileEscrowScript.
export let ESCROW_MASM = null;
try {
  const { readFileSync } = await import("node:fs");
  ESCROW_MASM = readFileSync(
    new URL("../notes/escrow.masm", import.meta.url),
    "utf8"
  );
} catch {
  ESCROW_MASM = null;
}

const GOLDILOCKS = (1n << 64n) - (1n << 32n) + 1n;

/** 8 random felts (2 words) — the release secret. Keep it off-chain. */
export function generateSecret() {
  const values = [];
  while (values.length < 8) {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    const v = BigInt(
      "0x" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")
    );
    if (v < GOLDILOCKS) values.push(v);
  }
  return values;
}

// Fresh Felt handles each call: SDK Felt objects are consumed by value.
export function secretFelts(secretValues) {
  return secretValues.map((v) => new sdk.Felt(BigInt(v)));
}

export function secretCommitment(secretValues) {
  return sdk.Poseidon2.hashElements(new sdk.FeltArray(secretFelts(secretValues)));
}

export async function compileEscrowScript(client, code = ESCROW_MASM) {
  if (!code) throw new Error("Escrow MASM source not provided");
  return client.compile.noteScript({ code });
}

/**
 * Build a private EscrowNote.
 * sender/recipient/token are AccountId objects; amount is bigint|number.
 * releaseHeight/reclaimHeight are block heights (reclaim must be > release).
 */
export function buildEscrowNote({
  script,
  senderId,
  recipientId,
  tokenId,
  amount,
  releaseHeight,
  reclaimHeight,
  secret,
}) {
  if (!(reclaimHeight > releaseHeight)) {
    throw new Error("reclaimHeight must be greater than releaseHeight");
  }
  const commitment = secretCommitment(secret);
  const storage = new sdk.NoteStorage(
    new sdk.FeltArray([
      recipientId.suffix(),
      recipientId.prefix(),
      senderId.suffix(),
      senderId.prefix(),
      new sdk.Felt(BigInt(releaseHeight)),
      new sdk.Felt(BigInt(reclaimHeight)),
      new sdk.Felt(0n),
      new sdk.Felt(0n),
      ...commitment.toFelts(),
    ])
  );
  const serialNum = sdk.Word.newFromFelts(secretFelts(generateSecret().slice(0, 4)));
  const recipient = new sdk.NoteRecipient(serialNum, script, storage);
  const assets = new sdk.NoteAssets([
    new sdk.FungibleAsset(tokenId, BigInt(amount)),
  ]);
  const metadata = new sdk.NoteMetadata(
    senderId,
    sdk.NoteType.Private,
    sdk.NoteTag.withAccountTarget(recipientId)
  );
  return new sdk.Note(assets, metadata, recipient);
}

/** Transaction request for the payer to emit the escrow note. */
export function createEscrowRequest(note) {
  const ownNotes = sdk.NoteArray ? new sdk.NoteArray() : [];
  if (sdk.NoteArray) ownNotes.push(note);
  else ownNotes.push(note);
  return new sdk.TransactionRequestBuilder()
    .withOwnOutputNotes(ownNotes)
    .build();
}

/** Claim request: recipient + release secret (args commitment + advice preimage). */
export function claimRequest(note, secret) {
  const commitment = secretCommitment(secret);
  const adviceMap = new sdk.AdviceMap();
  adviceMap.insert(
    secretCommitment(secret),
    new sdk.FeltArray(secretFelts(secret))
  );
  return new sdk.TransactionRequestBuilder()
    .withInputNotes(
      new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note, commitment)])
    )
    .extendAdviceMap(adviceMap)
    .build();
}

/**
 * Refund request: sender, no release secret needed. The script pipes an
 * args preimage at entry (see escrow.masm), so supply a fresh dummy
 * 8-felt preimage; its commitment is ignored on the refund path.
 */
export function refundRequest(note) {
  const dummy = generateSecret();
  const commitment = secretCommitment(dummy);
  const adviceMap = new sdk.AdviceMap();
  adviceMap.insert(
    secretCommitment(dummy),
    new sdk.FeltArray(secretFelts(dummy))
  );
  return new sdk.TransactionRequestBuilder()
    .withInputNotes(
      new sdk.NoteAndArgsArray([new sdk.NoteAndArgs(note, commitment)])
    )
    .extendAdviceMap(adviceMap)
    .build();
}
