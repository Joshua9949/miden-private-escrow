import { readFileSync } from "node:fs";
import { MidenClient } from "@miden-sdk/miden-sdk";

const code = readFileSync(new URL("../notes/escrow.masm", import.meta.url), "utf8");
const client = await MidenClient.createMock();
const script = await client.compile.noteScript({ code });
console.log("EscrowNote compiled OK");
console.log("script root:", script.root().toHex());
