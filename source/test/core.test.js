import { test } from "node:test";
import assert from "node:assert/strict";
import * as C from "../src/core.js";

// ---------- amounts ----------
test("parseAmount: decimals, zero, u64 bound, garbage", () => {
  assert.equal(C.parseAmount("1.25", 6), 1250000n);
  assert.equal(C.parseAmount("0.000000001", 9), 1n);
  assert.equal(C.parseAmount("18446744073709.551615", 6), C.U64_MAX);
  assert.throws(() => C.parseAmount("18446744073709.551616", 6), /u64/);
  assert.throws(() => C.parseAmount("0", 9), /大于 0/);
  assert.throws(() => C.parseAmount("1e5", 9), /格式/);
  assert.throws(() => C.parseAmount("1,000", 9), /格式/);
  assert.throws(() => C.parseAmount("1.1234567891", 9), /小数位/);
  assert.throws(() => C.parseAmount("1".repeat(40), 9), /过长/);
  assert.throws(() => C.parseAmount("<img src=x>", 9), /格式/);
});

test("formatAmount round-trips and never uses scientific notation", () => {
  assert.equal(C.formatAmount(1250000n, 6), "1.25");
  assert.equal(C.formatAmount(1n, 9), "0.000000001");
  assert.equal(C.formatAmount(5000000000n, 9), "5");
  assert.equal(C.formatAmount(123n, 0), "123");
  assert.equal(C.formatAmount(C.U64_MAX, 0), "18446744073709551615");
  for (const s of ["0.1", "1", "99999.999999"]) assert.equal(C.formatAmount(C.parseAmount(s, 6), 6), s);
});

// ---------- network ----------
test("checkNetwork: custom RPC pointing at the wrong cluster is refused", () => {
  assert.equal(C.checkNetwork("devnet", C.GENESIS.devnet).ok, true);
  const r = C.checkNetwork("devnet", C.GENESIS["mainnet-beta"]);
  assert.equal(r.ok, false);
  assert.equal(r.cluster, "mainnet-beta");
  assert.match(r.reason, /实际是 mainnet-beta/);
  assert.equal(C.checkNetwork("devnet", "notahash").ok, false);
});

test("explorerTxUrl validates signature shape", () => {
  const sig = "5".repeat(88);
  assert.equal(C.explorerTxUrl(sig, "mainnet-beta"), `https://solscan.io/tx/${sig}`);
  assert.equal(C.explorerTxUrl(sig, "devnet"), `https://solscan.io/tx/${sig}?cluster=devnet`);
  assert.throws(() => C.explorerTxUrl('"><script>', "devnet"));
  assert.throws(() => C.explorerTxUrl("abc", "devnet"));
});

// ---------- review↔sign binding (defends "confirm, then state flips to another tx") ----------
test("summariesMatch: identical key fields pass; any changed key field fails closed", () => {
  // decodeForReview never emits `from` (it asserts sender==owner instead), so decoded carries no `from`.
  const reviewed = { summary: { asset: "SOL", to: "B", amount: "1", mint: null, destAta: null, sourceAccount: null, priorityMicroLamports: null, from: "A", fee: "0.000005" } };
  const decoded = { asset: "SOL", to: "B", amount: "1", mint: null, destAta: null, sourceAccount: null, priorityMicroLamports: null };
  assert.equal(C.summariesMatch(reviewed, decoded).ok, true); // fee/from differences don't matter
  for (const [k, v] of [["to", "EVIL"], ["amount", "1000"], ["asset", "TOKEN"], ["mint", "M"], ["destAta", "ACCT"], ["priorityMicroLamports", "999"]]) {
    const r = C.summariesMatch(reviewed, { ...decoded, [k]: v });
    assert.equal(r.ok, false, `changing ${k} must fail`);
    assert.match(r.reason, /不一致/);
  }
});

test("summariesMatch: fails closed on missing summaries", () => {
  assert.equal(C.summariesMatch(null, { asset: "SOL" }).ok, false);
  assert.equal(C.summariesMatch({ summary: null }, { asset: "SOL" }).ok, false);
  assert.equal(C.summariesMatch({ summary: { asset: "SOL" } }, null).ok, false);
  // asset 缺失/为空不得蒙混过关
  assert.equal(C.summariesMatch({ summary: {} }, {}).ok, false);
});

test("summariesMatch: CU limit participates — raising it must fail (fee amplification)", () => {
  const base = { asset: "TOKEN", amount: "1", mint: "M", destAta: "A", sourceAccount: "S", priorityMicroLamports: "1000", cuLimit: "60000" };
  assert.equal(C.summariesMatch({ summary: base }, { ...base }).ok, true);
  // 把 CU 上限从 60000 改成 1400000（≈23 倍手续费上限）必须被拦
  assert.equal(C.summariesMatch({ summary: base }, { ...base, cuLimit: "1400000" }).ok, false);
  // 凭空加上 cuLimit 也必须被拦
  const noCu = { ...base }; delete noCu.cuLimit;
  assert.equal(C.summariesMatch({ summary: noCu }, { ...base, cuLimit: "60000" }).ok, false);
});

test("checkInstructionShape: exactly one transfer; at most one of each aux instruction", () => {
  assert.equal(C.checkInstructionShape({ transfers: 1, ataCreates: 0, cuLimits: 0, cuPrices: 0 }).ok, true);
  assert.equal(C.checkInstructionShape({ transfers: 1, ataCreates: 1, cuLimits: 1, cuPrices: 1 }).ok, true);
  // 0 笔或多笔转账都不合法（多笔是"前置一笔给攻击者"绕过解码器的攻击面）
  assert.equal(C.checkInstructionShape({ transfers: 0, ataCreates: 0, cuLimits: 0, cuPrices: 0 }).ok, false);
  assert.equal(C.checkInstructionShape({ transfers: 2, ataCreates: 0, cuLimits: 0, cuPrices: 0 }).ok, false);
  // 重复的 ATA / CU 指令一律拒绝
  assert.equal(C.checkInstructionShape({ transfers: 1, ataCreates: 2, cuLimits: 0, cuPrices: 0 }).ok, false);
  assert.equal(C.checkInstructionShape({ transfers: 1, ataCreates: 0, cuLimits: 2, cuPrices: 0 }).ok, false);
  assert.equal(C.checkInstructionShape({ transfers: 1, ataCreates: 0, cuLimits: 0, cuPrices: 2 }).ok, false);
});

test("regression (audit): TOKEN transfer to an EXISTING ATA must not be blocked", () => {
  // 收款方 ATA 已存在时交易里没有"创建 ATA"指令，解码器无法得出钱包地址 → decoded.to 缺失。
  // 复核必须仍然通过；收款方由 destAta+mint 锁定（sign() 另用冻结的钱包地址重推 ATA 校验）。
  const reviewed = { summary: { asset: "TOKEN", to: "WalletB", amount: "1.5", mint: "MintX", destAta: "AtaB", sourceAccount: "AtaA", priorityMicroLamports: null } };
  const decodedExisting = { asset: "TOKEN", amount: "1.5", mint: "MintX", destAta: "AtaB", sourceAccount: "AtaA", priorityMicroLamports: null }; // 无 to
  assert.equal(C.summariesMatch(reviewed, decodedExisting).ok, true, "ATA 已存在时不应被误拦");
  // 有创建指令时解码器会带 to，也应通过
  assert.equal(C.summariesMatch(reviewed, { ...decodedExisting, to: "WalletB" }).ok, true);
  // 但篡改收款账户 / mint / 金额仍必须拦下
  for (const [k, v] of [["destAta", "EvilAta"], ["mint", "EvilMint"], ["amount", "999"], ["sourceAccount", "Other"]]) {
    assert.equal(C.summariesMatch(reviewed, { ...decodedExisting, [k]: v }).ok, false, `${k} 被改必须拦`);
  }
  // 解析不出收款账户或 mint 时宁可拒签
  assert.equal(C.summariesMatch(reviewed, { ...decodedExisting, destAta: undefined }).ok, false);
  assert.equal(C.summariesMatch(reviewed, { ...decodedExisting, mint: undefined }).ok, false);
});

// ---------- assets ----------
const MINT_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT_B = "So11111111111111111111111111111111111111112";
const ACC_1 = "9wFFyRfZBsuAha4YcuxcXLKwMxJR43S7fPfQLusDBzvT";
const ACC_2 = "7UX2i7SucgLMQcfZ75s3VXmZZY4YRUyJN9X1RgfMoDUi";

test("buildTokenList: keyed, atomic, excludes zero and marks Token-2022 non-sendable", () => {
  const m = C.buildTokenList([
    { programId: C.TOKEN_PROGRAM, account: ACC_1, mint: MINT_A, amount: "1500000", decimals: 6 },
    { programId: C.TOKEN_PROGRAM, account: ACC_2, mint: MINT_B, amount: "0", decimals: 9 },
    { programId: C.TOKEN_2022_PROGRAM, account: ACC_2, mint: MINT_B, amount: "7", decimals: 0 },
  ]);
  assert.equal(m.size, 2);
  const a = m.get(C.assetKey(C.TOKEN_PROGRAM, MINT_A, ACC_1));
  assert.equal(a.display, "1.5"); assert.equal(a.sendable, true);
  const b = m.get(C.assetKey(C.TOKEN_2022_PROGRAM, MINT_B, ACC_2));
  assert.equal(b.sendable, false);
});

test("buildTokenList: a bad RPC entry throws instead of producing a partial list", () => {
  assert.throws(() => C.buildTokenList([
    { programId: C.TOKEN_PROGRAM, account: ACC_1, mint: MINT_A, amount: "1", decimals: 6 },
    { programId: C.TOKEN_PROGRAM, account: ACC_2, mint: "<b>x</b>", amount: "1", decimals: 6 },
  ]), /地址/);
  assert.throws(() => C.buildTokenList([{ programId: C.TOKEN_PROGRAM, account: ACC_1, mint: MINT_A, amount: "1e3", decimals: 6 }]), /余额/);
});

test("regression (review #1): asset selection survives a refresh that reorders tokens", () => {
  // Old code resolved the <select> value as an array index. With keys, the same
  // option value always resolves to the same position regardless of order.
  const before = C.buildTokenList([
    { programId: C.TOKEN_PROGRAM, account: ACC_1, mint: MINT_A, amount: "10", decimals: 0 },
    { programId: C.TOKEN_PROGRAM, account: ACC_2, mint: MINT_B, amount: "20", decimals: 0 },
  ]);
  const selected = [...before.keys()][0]; // user picked "A"
  const after = C.buildTokenList([
    { programId: C.TOKEN_PROGRAM, account: ACC_2, mint: MINT_B, amount: "20", decimals: 0 },
    { programId: C.TOKEN_PROGRAM, account: ACC_1, mint: MINT_A, amount: "10", decimals: 0 },
  ]);
  assert.equal(after.get(selected).mint, MINT_A);
  const gone = C.buildTokenList([{ programId: C.TOKEN_PROGRAM, account: ACC_2, mint: MINT_B, amount: "20", decimals: 0 }]);
  assert.equal(gone.get(selected), undefined); // main.js refuses to send when the key is missing
});

// ---------- recipient / budget ----------
test("checkRecipient rejects PDAs, programs and token accounts", () => {
  assert.equal(C.checkRecipient({ onCurve: false, info: null }).ok, false);
  assert.equal(C.checkRecipient({ onCurve: true, info: null }).ok, true);
  assert.equal(C.checkRecipient({ onCurve: true, info: { ownerProgram: C.SYSTEM_PROGRAM, executable: false } }).ok, true);
  assert.match(C.checkRecipient({ onCurve: true, info: { ownerProgram: C.TOKEN_PROGRAM, executable: false } }).reason, /代币账户/);
  assert.match(C.checkRecipient({ onCurve: true, info: { ownerProgram: "BPFLoaderUpgradeab1e11111111111111111111111", executable: true } }).reason, /程序/);
});

test("checkSolBudget: fee + rent + rent-exempt minimum for new accounts", () => {
  const fee = 5000n, rentMin = 890880n, ataRent = 2039280n;
  assert.equal(C.checkSolBudget({ kind: "SOL", solBalance: 10_000_000n, amountLamports: 1_000_000n, fee, recipientExists: true, rentExemptMin: rentMin }).ok, true);
  assert.match(C.checkSolBudget({ kind: "SOL", solBalance: 10_000_000n, amountLamports: 1000n, fee, recipientExists: false, rentExemptMin: rentMin }).reason, /免租/);
  assert.match(C.checkSolBudget({ kind: "SOL", solBalance: 1_000_000n, amountLamports: 1_000_000n, fee, recipientExists: true, rentExemptMin: rentMin }).reason, /余额不足/);
  // token transfer with plenty of tokens but no SOL for the ATA
  const r = C.checkSolBudget({ kind: "TOKEN", solBalance: 1_000_000n, fee, ataRent, rentExemptMin: rentMin });
  assert.equal(r.ok, false); assert.match(r.reason, /租金/);
  assert.equal(C.checkSolBudget({ kind: "TOKEN", solBalance: 3_000_000n, fee, ataRent, rentExemptMin: rentMin }).ok, true);
});

// ---------- ledger errors ----------
test("classifyLedgerError maps status codes without guessing blind-signing", () => {
  assert.equal(C.classifyLedgerError({ statusCode: 0x6985 }).kind, "rejected");
  assert.equal(C.classifyLedgerError({ statusCode: 0x5515 }).kind, "locked");
  assert.equal(C.classifyLedgerError({ statusCode: 0x6e01 }).kind, "wrong-app");
  const u = C.classifyLedgerError({ statusCode: 0x6a81, message: "x" });
  assert.equal(u.kind, "unparsable"); assert.match(u.text, /0x6a81/);
  assert.equal(C.classifyLedgerError({ message: "The device was disconnected" }).kind, "disconnected");
  assert.equal(C.classifyLedgerError(new Error("blind something")).kind, "unknown");
});

// ---------- state machine ----------
test("state machine: happy path and illegal jumps", () => {
  const j = C.createJob();
  for (const s of ["BUILDING", "REVIEW", "SIGNING", "BROADCASTING", "PENDING", "CONFIRMED", "IDLE"]) C.transition(j, s);
  assert.equal(j.state, "IDLE");
  assert.throws(() => C.transition(C.createJob(), "SIGNING"), /非法/);
  const k = C.createJob(); C.transition(k, "BUILDING"); C.transition(k, "REVIEW"); C.transition(k, "SIGNING");
  assert.throws(() => C.transition(k, "IDLE"), /非法/); // cannot abandon a tx mid-signing silently
});

test("regression (review #3): a new send is never allowed while a tx is pending or unknown", () => {
  for (const s of ["BUILDING", "REVIEW", "SIGNING", "BROADCASTING", "PENDING", "UNKNOWN"]) {
    assert.equal(C.canStartNewSend(s), false, s);
    assert.equal(C.mustLockSession(s), true, s);
  }
  for (const s of ["IDLE", "CONFIRMED", "FAILED_ONCHAIN", "EXPIRED", "PRESEND_FAILED"]) assert.equal(C.canStartNewSend(s), true, s);
});

test("classifyBroadcastError: only preflight rejections count as 'never sent'", () => {
  assert.equal(C.classifyBroadcastError(new Error("Transaction simulation failed: Blockhash not found")), "PRESEND_FAILED");
  assert.equal(C.classifyBroadcastError(new Error("failed to send transaction: signature verification failed")), "PRESEND_FAILED");
  assert.equal(C.classifyBroadcastError(new Error("This transaction has already been processed")), "PRESEND_FAILED");
  assert.equal(C.classifyBroadcastError(new Error("Failed to fetch")), "UNKNOWN");
  assert.equal(C.classifyBroadcastError(new Error("503 Service Unavailable")), "UNKNOWN");
  assert.equal(C.classifyBroadcastError(new Error("network timeout")), "UNKNOWN");
});

test("broadcastProbeDecision: 'sent' on any hit; 'not_sent' only after a clean all-missing window", () => {
  const N = C.BROADCAST_PROBE_ATTEMPTS;
  // 任一命中即认定已发出
  assert.equal(C.broadcastProbeDecision({ observations: ["missing", "found"], attempt: 2 }), "sent");
  // 单次 missing 不足以放行，窗口未满继续
  assert.equal(C.broadcastProbeDecision({ observations: ["missing"], attempt: 1 }), "keep_probing");
  // 整个窗口全都干净 missing → 才判未发出
  const allMissing = Array(N).fill("missing");
  assert.equal(C.broadcastProbeDecision({ observations: allMissing, attempt: N }), "not_sent");
  // 窗口内有 error 且无命中 → 不可证明未发出，转 unknown（绝不放行重发）
  const withError = Array(N).fill("missing"); withError[1] = "error";
  assert.equal(C.broadcastProbeDecision({ observations: withError, attempt: N }), "unknown");
  // 窗口未满但已出现 error → 继续探测（可能后续命中）
  assert.equal(C.broadcastProbeDecision({ observations: ["error"], attempt: 1 }), "keep_probing");
  // error 后又命中 → sent
  assert.equal(C.broadcastProbeDecision({ observations: ["error", "found"], attempt: 2 }), "sent");
});

test("regression (audit): a tx forwarded-but-not-yet-processed is not re-sent on a single miss", () => {
  // 模拟分发型中继：前 2 次探测 missing（已转发未处理），第 3 次才查到
  const N = C.BROADCAST_PROBE_ATTEMPTS;
  const obs = [];
  let verdict;
  for (let i = 0; i < N; i++) {
    obs.push(i < 2 ? "missing" : "found");
    verdict = C.broadcastProbeDecision({ observations: obs, attempt: i + 1 });
    if (verdict === "sent" || verdict === "not_sent" || verdict === "unknown") break;
  }
  assert.equal(verdict, "sent", "延迟处理后最终查到时应判已发出，不能中途按未发出删记录");
});

test("decideStatus: confirmed / failed / expired / still pending", () => {
  const lv = 1000;
  assert.equal(C.decideStatus({ status: { confirmationStatus: "confirmed", err: null }, blockHeight: 900, lastValidBlockHeight: lv }), "CONFIRMED");
  assert.equal(C.decideStatus({ status: { confirmationStatus: "finalized", err: null }, blockHeight: 2000, lastValidBlockHeight: lv }), "CONFIRMED");
  assert.equal(C.decideStatus({ status: { confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } }, blockHeight: 900, lastValidBlockHeight: lv }), "FAILED_ONCHAIN");
  assert.equal(C.decideStatus({ status: { confirmationStatus: "processed", err: null }, blockHeight: 2000, lastValidBlockHeight: lv }), "PENDING");
  assert.equal(C.decideStatus({ status: null, blockHeight: 1000, lastValidBlockHeight: lv }), "PENDING");
  assert.equal(C.decideStatus({ status: null, blockHeight: 1001, lastValidBlockHeight: lv }), "EXPIRED");
});

test("shouldDeclareExpired: needs height margin AND several consecutive observations (LB skew)", () => {
  const lv = 1000, M = C.EXPIRY_HEIGHT_MARGIN, N = C.EXPIRY_CONFIRMATIONS;
  const far = lv + M + 1; // 超出安全余量的高度
  // 刚过有效期但没超出余量：即便观测很多次也不判过期（挡住落后几个区块的节点）
  assert.equal(C.shouldDeclareExpired({ blockHeight: lv + 1, lastValidBlockHeight: lv, streak: 99 }), false);
  assert.equal(C.shouldDeclareExpired({ blockHeight: lv + M, lastValidBlockHeight: lv, streak: 99 }), false);
  // 超出余量但观测次数不够
  assert.equal(C.shouldDeclareExpired({ blockHeight: far, lastValidBlockHeight: lv, streak: N - 1 }), false);
  // 余量 + 足够次数才认定
  assert.equal(C.shouldDeclareExpired({ blockHeight: far, lastValidBlockHeight: lv, streak: N }), true);
  // 余量必须 > 0，阈值必须 > 2（安审要求留安全余量）
  assert.ok(M > 0 && N > 2);
  // 非法高度不得判过期
  assert.equal(C.shouldDeclareExpired({ blockHeight: NaN, lastValidBlockHeight: lv, streak: 99 }), false);
});

test("nextExpiryStreak: strictly consecutive — any non-qualifying tick resets to 0", () => {
  let s = 0;
  s = C.nextExpiryStreak(s, true);  assert.equal(s, 1);
  s = C.nextExpiryStreak(s, true);  assert.equal(s, 2);
  // 中间一次不合格（如 PENDING 且签名为空、高度落到落后节点）必须清零
  s = C.nextExpiryStreak(s, false); assert.equal(s, 0);
  s = C.nextExpiryStreak(s, true);  assert.equal(s, 1);
  // 从零开始的不合格观测保持 0
  assert.equal(C.nextExpiryStreak(0, false), 0);
  // 异常输入不会产出 NaN
  assert.equal(C.nextExpiryStreak(undefined, true), 1);
  assert.equal(C.nextExpiryStreak(NaN, true), 1);
});

test("regression: a lagging node cannot accumulate an expiry verdict across PENDING ticks", () => {
  const lv = 1000, M = C.EXPIRY_HEIGHT_MARGIN, N = C.EXPIRY_CONFIRMATIONS;
  // 模拟 LB：领先节点(高超期)与落后节点(低高度)交替返回，签名始终查不到
  const heights = [lv + M + 5, lv + 1, lv + M + 5, lv + 1, lv + M + 5, lv + 1, lv + M + 5, lv + 1];
  let streak = 0, declared = false;
  for (const h of heights) {
    const qualifying = C.pastExpiryMargin(h, lv); // status 为 null
    streak = C.nextExpiryStreak(streak, qualifying);
    if (qualifying && C.shouldDeclareExpired({ blockHeight: h, lastValidBlockHeight: lv, streak })) declared = true;
  }
  assert.equal(declared, false, "交替命中落后节点时绝不能判过期");
  // 对照：真正连续 N 次合格观测则应判过期
  let s2 = 0, ok = false;
  for (let i = 0; i < N; i++) {
    s2 = C.nextExpiryStreak(s2, true);
    if (C.shouldDeclareExpired({ blockHeight: lv + M + 5, lastValidBlockHeight: lv, streak: s2 })) ok = true;
  }
  assert.equal(ok, true);
});

test("regression (review #3): simulated 'RPC accepted but response lost' resolves to CONFIRMED via original signature, no re-sign", () => {
  // Simulate main.js's broadcast(): sendRawTransaction throws a network error
  // after the RPC actually accepted the tx. Then polling sees it confirmed.
  const j = C.createJob();
  for (const s of ["BUILDING", "REVIEW", "SIGNING", "BROADCASTING"]) C.transition(j, s);
  const next = C.classifyBroadcastError(new Error("Failed to fetch"));
  C.transition(j, next);
  assert.equal(j.state, "UNKNOWN");
  assert.equal(C.canStartNewSend(j.state), false);
  const found = C.decideStatus({ status: { confirmationStatus: "confirmed", err: null }, blockHeight: 10, lastValidBlockHeight: 100 });
  C.transition(j, found);
  assert.equal(j.state, "CONFIRMED");
});

// ---------- persistence ----------
test("job record round-trips and rejects tampered / cross-network records", () => {
  const rec = { signature: "5".repeat(88), rawTxB64: "AAAA", blockhash: "h", lastValidBlockHeight: 42, cluster: "devnet", genesisHash: C.GENESIS.devnet, owner: MINT_A, summary: {}, createdAt: 1 };
  const json = C.serializeJobRecord(rec);
  assert.deepEqual(C.parseJobRecord(json), rec);
  assert.equal(C.parseJobRecord(JSON.stringify({ ...rec, genesisHash: C.GENESIS["mainnet-beta"] })), null);
  assert.equal(C.parseJobRecord(JSON.stringify({ ...rec, signature: "<x>" })), null);
  assert.equal(C.parseJobRecord("not json"), null);
  assert.throws(() => C.serializeJobRecord({ ...rec, rawTxB64: undefined }), /缺少/);
});

// ---------- base58 ----------
test("base58Encode matches known vectors", () => {
  assert.equal(C.base58Encode(new Uint8Array(32)), "1".repeat(32));
  assert.equal(C.base58Encode(Uint8Array.from([0x00, 0x00, 0x01])), "112");
  assert.equal(C.base58Encode(Uint8Array.from([0xff])), "5Q");
  assert.equal(C.base58Encode(Buffer.from("hello world")), "StV1DL6CwTryKyV");
});

test("checkSolBudget: sender may not be left with a dust balance below rent-exempt minimum", () => {
  const fee = 5000n, rentMin = 890_880n;
  // 10 SOL-ish balance, send everything minus fee -> leftover 0: ok
  assert.equal(C.checkSolBudget({ kind: "SOL", solBalance: 10_000_000n, amountLamports: 9_995_000n, fee, recipientExists: true, rentExemptMin: rentMin }).ok, true);
  // leftover 100_000 lamports (< rentMin): rejected
  const r = C.checkSolBudget({ kind: "SOL", solBalance: 10_000_000n, amountLamports: 9_895_000n, fee, recipientExists: true, rentExemptMin: rentMin });
  assert.equal(r.ok, false); assert.match(r.reason, /低于免租最低额/);
  // leftover exactly rentMin: ok
  assert.equal(C.checkSolBudget({ kind: "SOL", solBalance: 10_000_000n, amountLamports: 10_000_000n - fee - rentMin, fee, recipientExists: true, rentExemptMin: rentMin }).ok, true);
});

test("decideStatus: a processed-level error is not final (block may be rolled back)", () => {
  assert.equal(C.decideStatus({ status: { confirmationStatus: "processed", err: { InstructionError: [0, "Custom"] } }, blockHeight: 1, lastValidBlockHeight: 100 }), "PENDING");
  assert.equal(C.decideStatus({ status: { confirmationStatus: "processed", err: null }, blockHeight: 1, lastValidBlockHeight: 100 }), "PENDING");
});

test("jobStorageKey: one slot per cluster+owner, rejects bad input", () => {
  const a = C.jobStorageKey("mainnet-beta", "11111111111111111111111111111111");
  const b = C.jobStorageKey("devnet", "11111111111111111111111111111111");
  assert.notEqual(a, b);
  assert.ok(a.startsWith(C.JOB_STORAGE_PREFIX + ":"));
  assert.throws(() => C.jobStorageKey("mainnet", "11111111111111111111111111111111"));
  assert.throws(() => C.jobStorageKey("devnet", "0OIl"));
});

test("priority fee: parse + ceil division", () => {
  assert.equal(C.parseMicroLamports(""), 0n);
  assert.equal(C.parseMicroLamports(" 1000 "), 1000n);
  assert.throws(() => C.parseMicroLamports("1.5"));
  assert.throws(() => C.parseMicroLamports("-1"));
  assert.equal(C.priorityFeeLamports(450, 0n), 0n);
  assert.equal(C.priorityFeeLamports(60_000, 10_000n), 600n);
  assert.equal(C.priorityFeeLamports(450, 1n), 1n); // rounds up
});

test("priority fee: hard cap rejects absurd values (guards against extra zeros)", () => {
  assert.equal(C.parseMicroLamports(String(C.MAX_PRIORITY_MICROLAMPORTS)), C.MAX_PRIORITY_MICROLAMPORTS); // boundary ok
  assert.throws(() => C.parseMicroLamports(String(C.MAX_PRIORITY_MICROLAMPORTS + 1n)));
  assert.throws(() => C.parseMicroLamports("10000000000")); // 11 digits, way over
  assert.throws(() => C.parseMicroLamports("1234567890")); // 10 digits fails the \d{1,9} regex
  // worst-case TOKEN fee at the cap stays bounded (~0.006 SOL), never unbounded
  assert.equal(C.priorityFeeLamports(60_000, C.MAX_PRIORITY_MICROLAMPORTS), 6_000_000n);
});

test("PUBLIC_RPC mainnet is not the official endpoint (it blocks browsers)", () => {
  assert.notEqual(C.PUBLIC_RPC["mainnet-beta"], "https://api.mainnet-beta.solana.com");
  for (const u of Object.values(C.PUBLIC_RPC)) assert.match(u, /^https:\/\//);
});
