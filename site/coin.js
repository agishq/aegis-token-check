/* ======= THE ONE PLACE TO EDIT THE COIN =======
   Every page reads from here. On launch day, paste the coin's address into `ca` and redeploy:
   the CA box, Copy button, Buy button, live chart and "check $AGIS" button all switch on by themselves.
   Only PUBLIC things go here. Never a private key or recovery phrase. */
window.COIN = {
  name: "Aegis",
  ticker: "AGIS",
  ca: "",            // the coin's mint address, e.g. "AbC...pump"; empty = "Launching soon"
  x: "",             // the X account link, e.g. "https://x.com/yourhandle"
  telegram: "",      // e.g. "https://t.me/..."
  discord: "",
  devWallet: "91anaHx18sA8oUTScuTchw6mcAvZh8SQr4WKjNqt6Rvz",     // public dev wallet address, shown in Transparency
  devHoldings: "",   // e.g. "2.1% of supply"
  tokenLock: "",     // e.g. "20M $AGIS locked until 2027-12-01 (proof link)"
};
