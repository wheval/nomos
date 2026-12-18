import { NextRequest, NextResponse } from "next/server";
import { validateAndParseAddress } from "starknet";
import { unauthorizedUnlessMerchant } from "@/server/merchantAuth";
import { getStore } from "@/server/store";
import { explainPoolError } from "@/server/signer/poolErrors";
import { minimumPayoutWei, payoutFeeWei } from "@/utils/fees";
import { getPayoutExecutor } from "@/server/signer/payoutExecutor";
import { isTokenSymbol, isValidNetworkIndex, TokenSymbols } from "@/utils/constants";

// POST: merchant-initiated withdrawal against their ledger balance.
// Checks the balance but does NOT debit until execution actually succeeds
// - a payout that fails to broadcast (e.g. the payout executor isn't
// configured yet) must never silently lose track of the merchant's funds.
export async function POST(request: NextRequest) {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const { merchantAddress, secretKey, destination, amountWei, token, mode, networkIndex } = body ?? {};
  if (
    typeof merchantAddress !== "string" ||
    typeof destination !== "string" ||
    typeof amountWei !== "string" ||
    (mode !== "withdraw" && mode !== "transfer")
  ) {
    return NextResponse.json(
      { error: "merchantAddress, destination, amountWei, and mode ('withdraw'|'transfer') are required." },
      { status: 400 }
    );
  }
  if (!isTokenSymbol(token)) {
    return NextResponse.json({ error: `token must be one of: ${TokenSymbols.join(", ")}.` }, { status: 400 });
  }
  if (!isValidNetworkIndex(networkIndex)) {
    return NextResponse.json({ error: "networkIndex is required and must be a supported network." }, { status: 400 });
  }

  let normalizedMerchant: string;
  let normalizedDestination: string;
  try {
    normalizedMerchant = validateAndParseAddress(merchantAddress);
    normalizedDestination = validateAndParseAddress(destination);
  } catch {
    return NextResponse.json({ error: "merchantAddress or destination is not a valid Starknet address." }, { status: 400 });
  }

  let requestedWei: bigint;
  try {
    requestedWei = BigInt(amountWei);
    if (requestedWei <= 0n) throw new Error();
  } catch {
    return NextResponse.json({ error: "amountWei must be a positive integer string (wei)." }, { status: 400 });
  }

  const denied = await unauthorizedUnlessMerchant({
    request,
    address: normalizedMerchant,
    networkIndex,
    secretKey: typeof secretKey === "string" ? secretKey : null,
  });
  if (denied) return denied;

  // A payout costs Nomos a pool fee plus gas regardless of size, so a
  // minimum forces batching — without it a merchant could withdraw per
  // payment and each settlement would cost more than the payment earned.
  const minimum = minimumPayoutWei(token);
  if (requestedWei < minimum) {
    return NextResponse.json(
      { error: `Minimum payout for ${token} is ${minimum} (requested ${requestedWei}).` },
      { status: 422 }
    );
  }

  // The fee comes out of the payout, like a bank transfer charge: the
  // merchant is debited what they asked for and receives that less the fee.
  const feeWei = payoutFeeWei(token);
  const sendWei = requestedWei - feeWei;
  if (sendWei <= 0n) {
    return NextResponse.json(
      { error: `Payout of ${requestedWei} does not cover the ${feeWei} ${token} payout fee.` },
      { status: 422 }
    );
  }

  const store = getStore();

  const balance = await store.getLedgerBalance(normalizedMerchant, token, networkIndex);
  if (balance < requestedWei) {
    return NextResponse.json(
      { error: `Insufficient balance: requested ${requestedWei}, available ${balance}.` },
      { status: 422 }
    );
  }

  // One payout in flight per merchant, per token, per network.
  //
  // The ledger is not debited until the payout has actually settled on-chain,
  // so between the balance check above and that debit the balance still reads
  // as available. Two requests in that window — a double-clicked withdraw
  // button, a client retry, two tabs — would both pass the check and both
  // execute, paying the merchant twice against one balance. Refusing the
  // second is the conservative half: a payout that is genuinely stuck resolves
  // to confirmed or failed and unblocks the next one.
  const inFlight = (await store.listPayoutsFor(normalizedMerchant, networkIndex)).find(
    (p) => p.token === token && (p.status === "pending" || p.status === "broadcasting")
  );
  if (inFlight) {
    return NextResponse.json(
      {
        error:
          `A ${token} payout is already in flight (${inFlight.id}, ${inFlight.status}). ` +
          `Wait for it to settle before starting another.`,
        payoutId: inFlight.id,
      },
      { status: 409 }
    );
  }

  const payout = await store.createPayout({
    merchantAddress: normalizedMerchant,
    networkIndex,
    destination: normalizedDestination,
    amountWei: sendWei,
    token,
    mode,
  });

  try {
    await store.updatePayoutStatus(payout.id, "broadcasting");
    const executor = getPayoutExecutor(networkIndex);
    const { txHash } =
      mode === "withdraw"
        ? await executor.executeWithdraw({ amountWei: sendWei, token, destination: normalizedDestination })
        : await executor.executeTransfer({ amountWei: sendWei, token, destination: normalizedDestination });

    // The money has now moved and cannot be recalled, so that fact is written
    // down before anything that could fail. It used to be written last, after
    // two ledger debits — and when the second of those hit a database
    // constraint, the catch below marked a payout that had actually settled
    // as "failed" and discarded its transaction hash. Funds gone, no record
    // of where, and a row that invites someone to retry and send twice.
    //
    // Ordering is the whole fix: record the irreversible thing first, then do
    // the bookkeeping that can be repaired later.
    await store.updatePayoutStatus(payout.id, "confirmed", txHash);

    // Debited in two entries so the merchant's history shows the payout and
    // the charge separately, rather than one number they have to reconcile.
    //
    // A failure here leaves a real, settled payout whose ledger is behind. It
    // must not turn into a retry — the funds are already spent — so it is
    // logged loudly for a human and the payout stays confirmed.
    try {
      await store.debitLedger({
        merchantAddress: normalizedMerchant,
        networkIndex,
        amountWei: sendWei,
        token,
        kind: "payout",
        payoutId: payout.id,
      });
      if (feeWei > 0n) {
        await store.debitLedger({
          merchantAddress: normalizedMerchant,
          networkIndex,
          amountWei: feeWei,
          token,
          kind: "payout_fee",
          payoutId: payout.id,
        });
      }
    } catch (ledgerError) {
      console.error(
        `[nomos payout] ${payout.id} SETTLED ON-CHAIN as ${txHash} but its ledger debit failed. ` +
          `The merchant's balance is overstated until this is corrected by hand. ` +
          `Do not re-run the payout.`,
        ledgerError
      );
    }
    return NextResponse.json(
      {
        ok: true,
        payoutId: payout.id,
        status: "confirmed",
        txHash,
        sentWei: sendWei.toString(),
        feeWei: feeWei.toString(),
      },
      { status: 201 }
    );
  } catch (err: unknown) {
    await store.updatePayoutStatus(payout.id, "failed");
    // The merchant gets a sentence; the log keeps the revert dump, which is
    // the only place it is actually useful.
    console.error(`[nomos payout] ${payout.id} failed:`, err);
    return NextResponse.json(
      { ok: false, payoutId: payout.id, status: "failed", error: explainPoolError(err) },
      { status: 502 }
    );
  }
}

// GET: payout history for a merchant. Dashboard session or bearer secret.
export async function GET(request: NextRequest) {
  const to = request.nextUrl.searchParams.get("to");
  const networkRaw = request.nextUrl.searchParams.get("network");

  if (!to) {
    return NextResponse.json({ error: "Missing ?to=<address>." }, { status: 400 });
  }
  const networkIndex = networkRaw !== null ? Number(networkRaw) : NaN;
  if (!isValidNetworkIndex(networkIndex)) {
    return NextResponse.json({ error: "Missing or invalid ?network=." }, { status: 400 });
  }
  let normalizedTo: string;
  try {
    normalizedTo = validateAndParseAddress(to);
  } catch {
    return NextResponse.json({ error: "to is not a valid Starknet address." }, { status: 400 });
  }
  const denied = await unauthorizedUnlessMerchant({ request, address: normalizedTo, networkIndex });
  if (denied) return denied;

  const store = getStore();

  const payouts = await store.listPayoutsFor(normalizedTo, networkIndex);
  return NextResponse.json({
    payouts: payouts.map((p) => ({ ...p, amountWei: p.amountWei.toString() })),
  });
}
