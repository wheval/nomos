"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { CallData, cairo, num } from "starknet";
import type { WALLET_API } from "@starknet-io/types-js";
import styles from "../../../uni.module.css";
import * as constants from "@/utils/constants";
import { useStoreWallet } from "../../Wallet/walletContext";
import { useFrontendProvider } from "../provider/providerContext";
import SelectWallet from "../WalletHandle/SelectWallet";
import { switchConnectedWalletNetwork } from "../WalletHandle/connectWallet";
import { networkLabel } from "@/utils/networks";
import ReceiptCard from "../ReceiptCard";
import PaymentReceipt from "./PaymentReceipt";
import { TokenLogo } from "../../TokenIcons";
import { maxFingerprintOverpay } from "@/utils/paymentFingerprint";
import { parseTokenAmount } from "@/utils/payments";
import { errorResult, receiptToResult, shortHex, fmtTokenAmount, type ActionResult } from "@/utils/receipt";

type Flow = "A" | "B";

// Append the payment's reference to the merchant's callback, preserving any
// query string they already set. Falls back to the bare URL if it somehow
// won't parse, rather than dropping the return link entirely.
function callbackWithReference(callbackUrl: string, reference: string | null): string {
  if (!reference) return callbackUrl;
  try {
    const url = new URL(callbackUrl);
    url.searchParams.set("reference", reference);
    return url.toString();
  } catch {
    return callbackUrl;
  }
}

type LinkData = {
  id: string;
  merchantName?: string | null;
  networkIndex: number;
  amountWei?: string;
  token: constants.TokenSymbol;
  note?: string;
  ref?: string;
  expiresAt?: number;
  revoked: boolean;
  expired: boolean;
  singleUse?: boolean;
  paid?: boolean;
  callbackUrl?: string;
  logoDataUrl?: string;
};

// Customer-facing checkout for a Payment Link. Fetches the canonical link
// record by id (GET /api/payment-links/[id]) instead of trusting raw URL
// query params - a link is inherently shareable, so anyone could edit a
// copied one before forwarding it; the amount/recipient a customer actually
// pays now always comes from the server-side record, not the URL. Settles
// into Nomos's own operating wallet — not the merchant directly — via one
// of two flows the customer picks:
//
//   Flow A ("Pay privately"): a private STRK20 transfer. Requires a
//   shielded-capable wallet (Ready, etc). Fully private end to end.
//
//   Flow B ("Pay with any wallet"): a plain public ERC-20 transfer. Works
//   with any Starknet wallet. The deposit itself is public, but which
//   merchant it's for stays private — see docs/ARCHITECTURE.md.
//
// Either way, the merchant is credited via their internal ledger balance,
// not by receiving funds directly — see docs/PRD.md for why.
export default function Checkout() {
  const params = useSearchParams();
  const id = params.get("id") ?? "";

  const [linkData, setLinkData] = useState<LinkData | null>(null);
  const [linkError, setLinkError] = useState("");
  const [loadingLink, setLoadingLink] = useState(true);

  useEffect(() => {
    if (!id) {
      setLoadingLink(false);
      return;
    }
    setLoadingLink(true);
    fetch(`/api/payment-links/${id}`)
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json())?.error ?? `HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => setLinkData(d))
      .catch((e) => setLinkError(e instanceof Error ? e.message : "Could not load this payment link."))
      .finally(() => setLoadingLink(false));
  }, [id]);

  // The exact amount this payer must send. A few micro-units above the link's
  // price, unique to this attempt, so the shielded note it produces names one
  // intent — see utils/paymentFingerprint.ts. Null until reserved, or for
  // open-amount links where the payer chooses and no fingerprint is possible.
  const [payableWei, setPayableWei] = useState<string | null>(null);

  // The reserved amount once it exists, the link's price until then. One
  // value drives both the figure on screen and the wallet call, so the payer
  // can never be shown one number and charged another.
  const fixedAmount = payableWei ?? linkData?.amountWei;
  const token: constants.TokenSymbol = linkData?.token ?? "STRK";
  const decimals = constants.tokenDecimals(token);
  const note = linkData?.note ?? null;
  const merchantName = linkData?.merchantName ?? null;
  const ref = linkData?.ref ?? null;
  const expiresAt = linkData?.expiresAt ?? null;
  const isExpired = Boolean(linkData?.expired);
  const isRevoked = Boolean(linkData?.revoked);
  // A settled invoice: payable once, and that payment already happened.
  const isAlreadyPaid = Boolean(linkData?.paid);

  const myFrontendProviderIndex = useFrontendProvider((state) => state.currentFrontendProviderIndex);
  const myWalletAccount = useStoreWallet((state) => state.myWalletAccount);
  const isConnected = useStoreWallet((state) => state.isConnected);

  const networkName = constants.Strk20Networks[myFrontendProviderIndex];
  const isStrk20Network = networkName !== undefined;
  // The link's own network is authoritative (see /api/payments, which
  // re-resolves it server-side too) - a customer's wallet connected to a
  // different network than the link would build the transaction against
  // the wrong operating wallet/token address entirely, and the server
  // would reject it after the fact. Catch that here instead.
  const linkNetworkName = linkData ? constants.Strk20Networks[linkData.networkIndex] : undefined;
  const networkMismatch = linkData !== null && myFrontendProviderIndex !== linkData.networkIndex;
  const operatingWallet = constants.operatingWalletAddress;
  const tokenAddress = constants.tokenAddressFor(token, myFrontendProviderIndex);
  const hasOperatingWallet = (() => {
    try {
      return num.toBigInt(operatingWallet) !== 0n;
    } catch {
      return false;
    }
  })();

  const [flow, setFlow] = useState<Flow>("A");
  const [customAmount, setCustomAmount] = useState("");
  const [amountError, setAmountError] = useState("");
  const [result, setResult] = useState<ActionResult | null>(null);
  const [paying, setPaying] = useState(false);
  // Phase, not just busy/idle: the wallet step and the on-chain wait are very
  // different waits and the button said "Confirm in your wallet" through both,
  // for up to twenty minutes.
  const [payPhase, setPayPhase] = useState<"idle" | "signing" | "confirming">("idle");
  // How long the wallet has had the request. The label cannot be driven by
  // the wallet's promise alone: for a shielded payment strk20InvokeTransaction
  // often never resolves, so "Confirm in your wallet…" would still be on
  // screen long after the payer had confirmed and the payment had landed.
  const [askedWalletAt, setAskedWalletAt] = useState<number | null>(null);
  const [waitingSeconds, setWaitingSeconds] = useState(0);
  // Set the instant a transaction is broadcast. Once this exists the payment
  // is in flight whatever happens next, so the page must never offer a clean
  // "Pay" again — a failed *receipt lookup* is not a failed payment, and
  // treating it as one is what lets someone pay the same link twice.
  const [broadcastTx, setBroadcastTx] = useState<string | null>(null);
  const [reportFailed, setReportFailed] = useState(false);
  // Stamped when the payment settles, so a receipt re-rendered later still
  // shows the date the money moved.
  const [paidAt, setPaidAt] = useState<number | null>(null);
  // A wallet can broadcast a transaction and never resolve its promise back to
  // the page — observed on Sepolia: the payment settled, Argent showed the
  // hash, and this page sat on "Confirm in your wallet" forever with nothing
  // to report. Without the hash the client cannot recover on its own, so the
  // payer is given a way to hand it over.
  const [stalled, setStalled] = useState(false);
  const [pendingAmountWei, setPendingAmountWei] = useState<bigint | null>(null);
  const [manualTx, setManualTx] = useState("");
  const [manualError, setManualError] = useState("");
  const [manualBusy, setManualBusy] = useState(false);
  // The server-side record of this attempt, created before the wallet is
  // invoked. It is what lets an arrival be attributed if this page never
  // reports back — see /api/payments/intent.
  const [intentId, setIntentId] = useState<string | null>(null);
  const [switchingWallet, setSwitchingWallet] = useState(false);
  // Returned by /api/payments once the deposit is recorded; handed to the
  // merchant's callback URL so their server can verify it.
  const [paidReference, setPaidReference] = useState<string | null>(null);

  const isPaid = result?.status === "ok";

  // Above the early returns below: hooks must run in the same order on every
  // render, and everything past this point can bail out.
  useEffect(() => {
    if (askedWalletAt === null) return;
    const id = setInterval(
      () => setWaitingSeconds(Math.floor((Date.now() - askedWalletAt) / 1000)),
      1000
    );
    return () => clearInterval(id);
  }, [askedWalletAt]);

  if (loadingLink) {
    return <div className={styles.panel} />;
  }

  if (!id || linkError || !linkData) {
    return (
      <div className={styles.panel}>
        <div className={styles.warn} style={{ padding: "12px 0" }}>
          {linkError || "This payment link is missing or invalid. Ask the business for a fresh link."}
        </div>
      </div>
    );
  }

  // Hands the transaction to the server until it sticks. Verification can
  // legitimately fail for a minute or two because the transaction has not been
  // mined yet, and giving up on the first 422 is how a real payment ends up
  // unrecorded.
  async function reportPayment(
    txHash: string,
    amountWei: bigint,
    // Passed explicitly rather than read from state: the intent is created
    // moments earlier in the same handler, and a state update is not
    // guaranteed to have committed by the time this runs.
    intent: string | null,
    attempt = 0
  ): Promise<void> {
    if (!linkData) return;
    try {
      const r = await fetch("/api/payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          flow,
          amountWei: amountWei.toString(),
          token,
          txHash,
          networkIndex: myFrontendProviderIndex,
          linkId: linkData.id,
          intentId: intent,
        }),
      });
      if (r.ok) {
        const d = await r.json().catch(() => null);
        if (d?.reference) setPaidReference(d.reference);
        setReportFailed(false);
        return;
      }
      // 409 means it is already recorded — that is success, not a retry.
      if (r.status === 409) return;
    } catch {
      // Network blip; falls through to the retry below.
    }
    if (attempt < 8) {
      setTimeout(() => void reportPayment(txHash, amountWei, intent, attempt + 1), 5000);
    } else {
      // Out of attempts. The money moved, so say so plainly and keep the hash
      // on screen rather than pretending nothing happened.
      setReportFailed(true);
    }
  }

  // Ask the server whether the payment arrived, rather than waiting on the
  // wallet to tell us. The private-transfer call can broadcast and never
  // resolve — public payments return their hash, private ones are the ones
  // that go missing — so this is what actually closes the loop. The server
  // finds the note by its reserved amount and settles it.
  function pollIntent(intent: string, amountWei: bigint) {
    let attempts = 0;
    const tick = async () => {
      attempts += 1;
      try {
        const r = await fetch(`/api/payments/intent/${intent}`);
        const d = await r.json();
        if (d?.status === "paid") {
          setPaidReference(d.reference ?? null);
          setPaidAt((prev) => prev ?? Math.floor(Date.now() / 1000));
          // Keep the transaction hash if the wallet already gave us one.
          //
          // Polling starts before the wallet is invoked, so it can settle the
          // payment first and used to overwrite the result wholesale — taking
          // the hash row out of a receipt that had it. The hash is the one
          // thing a payer can carry away and check for themselves, so it is
          // preserved rather than replaced.
          setResult((prev) => {
            const knownHash = prev?.rows?.find((r) => r.hash)?.hash;
            return {
              status: "ok",
              title: "Payment received",
              rows: [
                { label: "Amount", value: `${fmtTokenAmount(amountWei, decimals)} ${token}` },
                ...(knownHash
                  ? [{ label: "Transaction", value: shortHex(knownHash), hash: knownHash }]
                  : []),
              ],
            };
          });
          return;
        }
      } catch {
        // Keep polling; a blip is not an answer.
      }
      // Every 5s for five minutes. Long enough for a slow block and a slow
      // prover, short enough that a payer is not left staring.
      if (attempts < 60) setTimeout(() => void tick(), 5_000);
    };
    // Give the wallet a real chance to answer first.
    //
    // Polling exists for the wallet that never comes back, but it used to
    // start after four seconds — sooner than a wallet can realistically
    // return — so on mainnet, where the hash does come back, the poll won the
    // race and settled the payment as "settled privately" with no hash at
    // all. The safety net was taking the better outcome away. Twenty seconds
    // is past the normal wallet round trip and well short of giving up.
    setTimeout(() => void tick(), 20_000);
  }

  async function handlePay() {
    setResult(null);
    if (!linkData) return; // unreachable past the guard above, keeps TS happy
    if (isExpired) {
      setResult(errorResult("This payment link has expired."));
      return;
    }
    if (isRevoked) {
      setResult(errorResult("This payment link has been revoked."));
      return;
    }
    if (isAlreadyPaid) {
      setResult(errorResult("This invoice has already been paid."));
      return;
    }
    const amountStr = fixedAmount ? fmtTokenAmount(BigInt(fixedAmount), decimals) : customAmount;
    let amountWei = parseTokenAmount(amountStr, decimals);
    if (amountWei === null) {
      setAmountError("Enter a positive amount, e.g. 25 or 12.5");
      return;
    }
    setAmountError("");
    if (!myWalletAccount) {
      setResult(errorResult("No wallet connected."));
      return;
    }
    if (networkMismatch) {
      setResult(errorResult(`Switch your wallet to ${linkNetworkName ?? "the right network"} to pay this link.`));
      return;
    }
    if (!hasOperatingWallet) {
      setResult(errorResult("Nomos's operating wallet isn't configured on this deployment."));
      return;
    }
    setPaying(true);
    setPayPhase("signing");
    setAskedWalletAt(Date.now());
    setWaitingSeconds(0);
    setStalled(false);
    setPendingAmountWei(amountWei);

    // Normally reserved on load, along with the amount being paid. An
    // open-amount link has no price to reserve against, so its intent is
    // created here instead, once the payer has chosen a figure.
    let createdIntentId: string | null = intentId;
    // The server decides what this attempt must pay: normally the price, and
    // a few micro-units above it only when another attempt is already holding
    // that figure. Whatever it says has to be the amount the wallet is asked
    // for, or the note that arrives will not match the intent waiting for it
    // and settlement falls back to needing a transaction hash. This response
    // used to be read for its id alone and its amount thrown away, which left
    // the reservation decorative.
    if (!createdIntentId) {
      try {
        const r = await fetch("/api/payments/intent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ linkId: linkData.id, flow, amountWei: amountWei.toString() }),
        });
        if (r.ok) {
          const d = (await r.json()) as { intentId?: string; amountWei?: string };
          createdIntentId = d.intentId ?? null;
          setIntentId(createdIntentId);
          if (d.amountWei) {
            const reserved = BigInt(d.amountWei);
            // Never silently charge more than the payer agreed to. The offset
            // is bounded by design; anything larger means something is wrong,
            // and paying the figure on screen is the safe way to be wrong.
            if (reserved >= amountWei && reserved - amountWei <= maxFingerprintOverpay(token)) {
              amountWei = reserved;
              setPayableWei(d.amountWei);
            }
          }
        }
      } catch {
        // Offline or blocked; the fallbacks still apply.
      }
    }
    // Long enough that a careful payer reading their wallet is not nagged,
    // short enough that a hung promise does not look like a frozen page.
    const stallTimer = setTimeout(() => setStalled(true), 45_000);
    // Started before the wallet call, not after it. If that promise never
    // resolves — which is exactly the failure this is here for — nothing
    // after the await would ever run.
    if (createdIntentId) pollIntent(createdIntentId, amountWei);
    try {
      let txH: string;
      if (flow === "A") {
        const actions: WALLET_API.STRK20_ACTION[] = [
          { type: "transfer", token: tokenAddress, amount: num.toHex(amountWei), recipient: operatingWallet },
        ];
        const r = await myWalletAccount.strk20InvokeTransaction(actions);
        txH = r.transaction_hash;
      } else {
        // Flow B: an ordinary public ERC-20 transfer — needs no STRK20
        // wallet support, works with any connected Starknet account.
        const r = await myWalletAccount.execute([
          {
            contractAddress: tokenAddress,
            entrypoint: "transfer",
            calldata: CallData.compile({ recipient: operatingWallet, amount: cairo.uint256(amountWei) }),
          },
        ]);
        txH = r.transaction_hash;
      }
      setBroadcastTx(txH);
      setPaidAt(Math.floor(Date.now() / 1000));
      setPayPhase("confirming");
      // Additive, not a replacement. Polling starts before the wallet call and
      // can settle the payment first; if it already reported success, adding
      // the hash must not knock the receipt back to "waiting".
      setResult((prev) => ({
        status: prev?.status === "ok" ? "ok" : "pending",
        title: prev?.status === "ok" ? "Payment received" : "Waiting for confirmation…",
        rows: [
          { label: "Amount", value: `${fmtTokenAmount(amountWei, decimals)} ${token}` },
          { label: "Transaction", value: shortHex(txH), hash: txH },
        ],
      }));

      // Report the payment the moment a hash exists, not after a receipt poll
      // succeeds. This used to sit behind `if (final.status === "ok")`, so a
      // failed *lookup* meant the payment was never reported at all — the
      // customer paid, the merchant was never credited, and the page invited
      // them to pay again. The server verifies the hash on-chain itself, which
      // is the authority here; the client's job is only to hand it over.
      void reportPayment(txH, amountWei, createdIntentId);

      const provider = constants.myFrontendProviders[myFrontendProviderIndex];
      const txR = await provider.waitForTransaction(txH, { retries: 400, retryInterval: 3000 });
      setResult(receiptToResult(txR, txH, `${fmtTokenAmount(amountWei, decimals)} ${token}`));
    } catch (error: unknown) {
      setResult(errorResult(error instanceof Error ? error.message : String(error)));
    } finally {
      clearTimeout(stallTimer);
      setPaying(false);
      setPayPhase("idle");
    }
  }

  // Reports a hash the payer supplies themselves, for when the wallet never
  // returned one. The server verifies it on-chain exactly as it would ours, so
  // a wrong or invented hash is rejected rather than trusted.
  async function submitManualTx() {
    const hash = manualTx.trim();
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(hash)) {
      setManualError("That doesn't look like a transaction hash.");
      return;
    }
    if (pendingAmountWei === null) {
      setManualError("Start the payment first, then paste the hash.");
      return;
    }
    setManualError("");
    setManualBusy(true);
    setBroadcastTx(hash);
    try {
      await reportPayment(hash, pendingAmountWei, intentId);
      setResult({
        status: "pending",
        title: "Checking your payment…",
        rows: [{ label: "Transaction", value: shortHex(hash), hash }],
      });
    } finally {
      setManualBusy(false);
    }
  }

  async function handleSwitchToLinkNetwork() {
    if (!linkData) return;
    setSwitchingWallet(true);
    try {
      await switchConnectedWalletNetwork(linkData.networkIndex);
      useFrontendProvider.getState().setCurrentFrontendProviderIndex(linkData.networkIndex);
    } catch (e: unknown) {
      setResult(errorResult(e instanceof Error ? e.message : "Could not switch wallet network."));
    } finally {
      setSwitchingWallet(false);
    }
  }

  return (
    /* Two panels: who and what on the left, how to pay on the right. This is
       what every hosted checkout converges on (Radom, Coinbase Commerce, the
       reference designs) because the two halves answer different questions
       and a payer reads them in that order. Stacks to one column on mobile,
       where the order becomes context-then-payment vertically. */
    <div className={styles.checkoutSplit}>
      <aside className={styles.checkoutBrandPanel}>
      <div className={styles.checkoutIdentity}>
        {linkData?.logoDataUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img className={styles.checkoutLogo} src={linkData.logoDataUrl} alt="" />
        ) : null}
        <div className={styles.checkoutPayee}>
          <span className={styles.checkoutPayeeLabel}>Paying</span>
          <span className={styles.checkoutPayeeName}>{merchantName ?? "this business"}</span>
          {/* Funds settle to Nomos, not to the business directly. Saying so
              is the honest counterpart to hiding the merchant's wallet: a
              payer who checks the transaction will see a Nomos address, and
              should have been told that here rather than discovering it. */}
          <span className={styles.checkoutPayeeVia}>Payments processed by Nomos</span>
        </div>
      </div>

      <div className={styles.checkoutAmountBlock}>
        {note ? <div className={styles.checkoutLineItem}>{note}</div> : null}
        <div className={styles.checkoutAmountValue}>
          {/* On an open-amount link the headline follows what the payer is
              typing on the right. It used to sit on "Enter amount" while they
              filled the field, so the two halves of the page disagreed about
              what was being paid. */}
          {fixedAmount !== undefined || customAmount.trim() ? (
            <>
              {fixedAmount !== undefined
                ? fmtTokenAmount(BigInt(fixedAmount), decimals)
                : customAmount.trim()}
              <span className={styles.checkoutAmountToken}>
                <TokenLogo symbol={token} size={20} />
                {token}
              </span>
            </>
          ) : (
            "Enter amount"
          )}
        </div>
      </div>

      {/* Order reference sits with the order, not with the payment controls.
          Expiry is deliberately not repeated here — the countdown states it
          in the form a payer can actually act on. */}
      {ref ? (
        <div className={styles.checkoutOrderMeta}>
          <span className={styles.summaryLabel}>Reference</span>
          <span className={styles.summaryValue}>{ref}</span>
        </div>
      ) : null}

      {/* Sits at the foot of the brand panel, the way a hosted checkout
          always attributes itself — the payer is on a Nomos page, not the
          merchant's, and should be able to see that. */}
      <div className={styles.checkoutPoweredBy}>Checkout by Nomos</div>
      </aside>

      <div className={styles.checkoutPayPanel}>
      <ExpiryCountdown expiresAt={expiresAt} paid={isPaid || isAlreadyPaid} />

      {isPaid || isExpired || isRevoked || isAlreadyPaid ? null : (
        <div className={styles.field}>
          <label className={styles.fieldLabel}>Payment method</label>
          <div className={styles.methodGrid}>
            {/* Private is the headline option, not the constrained one. The
                cards used to read "Pay privately / Shielded wallet" against
                "Any wallet", which framed privacy as the restriction and the
                public path as the easy default — backwards for a product
                whose whole point is that the payment stays off the ledger.
                Each card now says what the payer gets, not what it requires. */}
            <button
              type="button"
              className={`${styles.methodCard} ${flow === "A" ? styles.methodCardActive : ""}`}
              onClick={() => setFlow("A")}
            >
              <span className={styles.methodCardBadge}>Recommended</span>
              <ShieldIcon />
              <span className={styles.methodCardTitle}>Private payment</span>
              <span className={styles.methodCardSub}>Nothing appears on-chain</span>
            </button>
            <button
              type="button"
              className={`${styles.methodCard} ${flow === "B" ? styles.methodCardActive : ""}`}
              onClick={() => setFlow("B")}
            >
              <WalletIcon />
              <span className={styles.methodCardTitle}>Standard payment</span>
              <span className={styles.methodCardSub}>Visible on-chain</span>
            </button>
          </div>
          <p className={styles.sectionSub} style={{ margin: "10px 0 0", fontSize: 12.5 }}>
            {flow === "A"
              ? "The amount, and that you paid at all, stay off the public chain. Needs a shielded wallet — Ready or Xverse."
              : "An ordinary transfer, so the amount is public. Which business you paid still stays private."}
          </p>
          <WalletStrip flow={flow} />
        </div>
      )}

      {isPaid ? (
        <>
          {/* A receipt rather than a success message: something the payer can
              file, forward, or quote back to the business weeks later. */}
          <PaymentReceipt
            merchantName={merchantName}
            logoDataUrl={linkData.logoDataUrl}
            amount={
              fixedAmount !== undefined
                ? fmtTokenAmount(BigInt(fixedAmount), decimals)
                : customAmount
            }
            token={token}
            reference={paidReference}
            txHash={broadcastTx}
            flow={flow}
            networkIndex={myFrontendProviderIndex}
            paidAt={paidAt ?? Math.floor(Date.now() / 1000)}
          />
          {linkData.callbackUrl ? (
            <div className={styles.nextSteps} style={{ maxWidth: 280, margin: "14px auto 0" }}>
              {/* The reference travels with the payer so the merchant's server
                  can verify it, the same shape as Paystack's callback. */}
              <a href={callbackWithReference(linkData.callbackUrl, paidReference)}>
                Return to the business →
              </a>
            </div>
          ) : null}
        </>
      ) : isAlreadyPaid ? (
        <div className={styles.warn} style={{ padding: "0 0 12px" }}>
          This invoice has already been paid. Nothing to do here — check with the business if
          you think that&apos;s wrong.
        </div>
      ) : isRevoked ? (
        <div className={styles.warn} style={{ padding: "0 0 12px" }}>
          This payment link has been revoked. Ask the business for a fresh one.
        </div>
      ) : isExpired ? (
        <div className={styles.warn} style={{ padding: "0 0 12px" }}>
          This payment link has expired. Ask the business for a fresh one.
        </div>
      ) : fixedAmount === undefined ? (
        <div className={styles.field}>
          <label className={styles.fieldLabel} htmlFor="customAmount">
            Amount ({token})
          </label>
          <input
            id="customAmount"
            className={styles.textInput}
            placeholder="e.g. 25"
            inputMode="decimal"
            value={customAmount}
            onChange={(e) => setCustomAmount(e.target.value)}
          />
          {amountError ? <div className={styles.errorText}>{amountError}</div> : null}
        </div>
      ) : null}

      {!isPaid && !isStrk20Network && isConnected ? (
        <div className={styles.warn}>
          Nomos requires Mainnet or Sepolia — switch your wallet network.
        </div>
      ) : !isPaid && networkMismatch && isConnected ? (
        <div className={styles.warn}>
          This link expects {networkLabel(linkData?.networkIndex ?? 2)} ({linkNetworkName?.toLowerCase()}).
          <button
            type="button"
            className={styles.testBannerAction}
            style={{ marginLeft: 8 }}
            disabled={switchingWallet}
            onClick={() => void handleSwitchToLinkNetwork()}
          >
            {switchingWallet ? "Switching…" : "Switch wallet network →"}
          </button>
        </div>
      ) : null}

      {isPaid || isExpired || isRevoked || isAlreadyPaid ? null : isConnected ? (
        <button
          className={styles.btnCta}
          // Disabled for good once a transaction is broadcast. Re-enabling
          // after a failed receipt lookup is what let the same link be paid
          // twice: the lookup failed, the payment had not.
          disabled={!isStrk20Network || networkMismatch || paying || broadcastTx !== null}
          onClick={handlePay}
        >
          {payPhase === "confirming" || broadcastTx !== null
            ? "Payment sent — confirming…"
            : payPhase === "signing"
              ? // Past the point where a payer is still reading the prompt,
                // stop claiming to wait on them. Either they approved and the
                // note is on its way, or they have not — and in both cases
                // what this page is doing is watching the chain.
                waitingSeconds < 15
                ? "Confirm in your wallet…"
                : "Watching for your payment…"
              : "Pay"}
        </button>
      ) : (
        <SelectWallet variant="ctaBig" />
      )}

      {/* Since settlement no longer depends on this tab (server/intentSweep.ts),
          say so. A payer watching a spinner assumes leaving loses their money,
          and for a shielded payment the wait is a block plus note discovery —
          long enough that the assumption matters. */}
      {!isPaid && payPhase === "signing" && waitingSeconds >= 15 && !stalled && !broadcastTx ? (
        <p className={styles.payWaitNote}>
          Checking the chain for your payment. Once you&apos;ve approved it in your
          wallet this completes on its own — you can close this page.
        </p>
      ) : null}

      {/* The wallet never came back. The payment may well have gone through —
          it did, the one time this was observed — so offer the one thing that
          recovers it: the hash, which the server verifies on-chain anyway. */}
      {!isPaid && stalled && !broadcastTx ? (
        <div className={styles.stalledBox}>
          <div className={styles.stalledTitle}>Still waiting on your wallet</div>
          <p className={styles.stalledBody}>
            If you already approved the payment, your wallet may not have sent
            the confirmation back to this page. Paste the transaction hash from
            your wallet&apos;s activity and we&apos;ll finish up.
          </p>
          <div className={styles.stalledRow}>
            <input
              className={styles.textInput}
              placeholder="0x…"
              value={manualTx}
              onChange={(e) => setManualTx(e.target.value)}
              aria-label="Transaction hash"
            />
            <button
              type="button"
              className={styles.settingsBtn}
              disabled={manualBusy}
              onClick={() => void submitManualTx()}
            >
              {manualBusy ? "Checking…" : "Submit"}
            </button>
          </div>
          {manualError ? <div className={styles.errorText}>{manualError}</div> : null}
        </div>
      ) : null}

      {/* The payment happened but we could not get it recorded. Never silently
          swallow this: the payer's money has moved and the merchant's console
          does not know, so surface the hash they will need to quote. */}
      {reportFailed && broadcastTx ? (
        <div className={styles.warn} style={{ padding: "10px 0 0" }}>
          Your payment was sent, but we could not confirm it with the business
          automatically. Quote this transaction to them: {shortHex(broadcastTx)}
        </div>
      ) : null}

      {isPaid || isExpired || isRevoked || isAlreadyPaid ? null : <PayOnPhone />}

      {isPaid || isExpired || isRevoked || isAlreadyPaid ? null : (
        <div className={styles.trustRow}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <rect x="5" y="11" width="14" height="9" rx="2" stroke="currentColor" strokeWidth="2" />
            <path d="M8 11V7a4 4 0 0 1 8 0v4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
          {flow === "A" ? "Shielded through the STRK20 privacy pool" : "Which business you paid stays private"}
        </div>
      )}

      {result ? <ReceiptCard result={result} providerIndex={myFrontendProviderIndex} /> : null}
      </div>
    </div>
  );
}

// Wallets the payer actually has, not a hardcoded row of brand logos. A
// payer's real question at this point is "will this work with what I've got",
// and showing the wallets present in their browser answers it directly —
// while an empty strip is itself the honest answer that none are installed.
//
// Flow A needs shielded support, which today means Ready; Flow B works with
// anything. Filtering per flow keeps the strip from promising a wallet that
// cannot complete the selected method.
// Starknet wallets live in a phone's wallet app browser, so a payer on a
// desktop often cannot complete a payment on the machine they opened the link
// on. This hands them the page rather than asking them to retype a URL.
//
// The QR encodes this checkout's own URL — not a payment request — so a
// failed scan is a dead end, never a misdirected payment.
// A Checkout Session expires in 30 minutes by default, and a payer who does
// not know that will lose a payment part-way through. Payment Links usually
// carry no expiry at all, so this renders nothing rather than inventing
// urgency where none exists.
//
// Hidden once paid: a countdown next to a completed payment reads as though
// something is still owed.
function ExpiryCountdown({ expiresAt, paid }: { expiresAt: number | null; paid: boolean }) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    if (expiresAt === null || paid) return;
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(t);
  }, [expiresAt, paid]);

  if (expiresAt === null || paid) return null;

  const left = expiresAt - now;
  if (left <= 0) {
    return <div className={`${styles.checkoutTimer} ${styles.checkoutTimerLow}`}>This payment window has closed</div>;
  }

  const mins = Math.floor(left / 60);
  const secs = left % 60;
  const hours = Math.floor(mins / 60);
  const clock =
    hours > 0
      ? `${hours}:${String(mins % 60).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
      : `${mins}:${String(secs).padStart(2, "0")}`;

  // Under two minutes is when a payer needs to feel it, not before.
  const low = left < 120;
  return (
    <div className={`${styles.checkoutTimer} ${low ? styles.checkoutTimerLow : ""}`}>
      <span className={styles.checkoutTimerLabel}>Time remaining</span>
      <span className={styles.checkoutTimerValue}>{clock}</span>
    </div>
  );
}

function PayOnPhone() {
  const [open, setOpen] = useState(false);
  const [src, setSrc] = useState<string | null>(null);

  useEffect(() => {
    if (!open || src) return;
    let cancelled = false;
    // Dynamic import: the encoder is only needed if a payer asks for it, and
    // it has no business in the main checkout bundle.
    import("qrcode")
      .then((QR) =>
        QR.toDataURL(window.location.href, { margin: 1, width: 320, errorCorrectionLevel: "M" })
      )
      .then((url) => {
        if (!cancelled) setSrc(url);
      })
      .catch(() => {
        if (!cancelled) setSrc(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, src]);

  return (
    <div className={styles.payOnPhone}>
      <button type="button" className={styles.payOnPhoneToggle} onClick={() => setOpen((v) => !v)}>
        {open ? "Hide QR code" : "Pay from your phone"}
      </button>
      {open ? (
        <div className={styles.payOnPhoneBody}>
          {src ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img className={styles.payOnPhoneQr} src={src} alt="QR code linking to this checkout page" />
          ) : (
            <div className={styles.payOnPhoneQr} aria-hidden="true" />
          )}
          <p className={styles.payOnPhoneHint}>
            Scan with your phone to open this page in your wallet app.
          </p>
        </div>
      ) : null}
    </div>
  );
}

function WalletStrip({ flow }: { flow: Flow }) {
  const [wallets, setWallets] = useState<{ name: string; icon: string }[]>([]);

  useEffect(() => {
    // Same discovery store and options as the wallet picker — eip1193Adapters:[]
    // keeps MetaMask's Snap probing (and its unlock popup) out of the page.
    let unsub: (() => void) | undefined;
    let cancelled = false;
    const toIcons = (list: readonly { name: string; icon?: unknown }[]) =>
      list.map((w) => ({ name: w.name, icon: String(w.icon ?? "") })).filter((w) => w.icon);

    import("@starknet-io/get-starknet-discovery")
      .then(({ createStore }) => {
        if (cancelled) return;
        const store = createStore({ eip1193Adapters: [] });
        setWallets(toIcons(store.getWallets()));
        unsub = store.subscribe((next) => setWallets(toIcons(next)));
      })
      .catch(() => {
        // Discovery is a nicety; the payment works without the strip.
      });

    return () => {
      cancelled = true;
      unsub?.();
    };
  }, []);

  const shown = flow === "A" ? wallets.filter((w) => /ready|argent/i.test(w.name)) : wallets;
  if (shown.length === 0) return null;

  return (
    <div className={styles.walletStrip}>
      <span className={styles.walletStripLabel}>Works with</span>
      {shown.slice(0, 4).map((w) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img key={w.name} className={styles.walletStripIcon} src={w.icon} alt={w.name} title={w.name} />
      ))}
    </div>
  );
}

function ShieldIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path d="M12 3l7 3v6c0 4.5-3 8-7 9-4-1-7-4.5-7-9V6l7-3z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M9 12l2 2 4-4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
function WalletIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <rect x="3" y="6" width="18" height="13" rx="2" stroke="currentColor" strokeWidth="2" />
      <path d="M3 10h18" stroke="currentColor" strokeWidth="2" />
      <circle cx="16.5" cy="14.5" r="1.2" fill="currentColor" />
    </svg>
  );
}
