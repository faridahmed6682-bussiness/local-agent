# লাইভ কল — ফোনে যাচাই (Phone Check)

> এই ফাইলটি audit cluster VOICE (`fix/a20-voice`) এর জন্য। স্যান্ডবক্স থেকে আসল ভয়েস কল
> চালানো যায়নি — নিচের ধাপগুলো ইউজারের ফোনে চালাতে হবে। প্রতিটি ধাপের পাশে লেখা আছে
> কোন টেস্ট/কোড দিয়ে সেটা প্রমাণিত (sandbox evidence) আর কোনটা ফোনে না চালালে জানা যাবে না।

**শুরুর আগে:** এই ব্রাঞ্চের কোড ডিপ্লয় করা সাইট খুলুন (coordinator মার্জ + ডিপ্লয় করবে),
Gemini API key সেট আছে কি না দেখুন (লাইভ কল Gemini Live ব্যবহার করে), আর ফোনে
ইন্টারনেট স্থিতিশীল রাখুন।

## ধাপ ১ — কল শুরু (Behaviour 1)

1. চ্যাট খুলুন। নিচে মেসেজ লেখার বাক্সের পাশে **মাইকের বোতাম** চাপুন।
2. ব্রাউজার মাইকের অনুমতি চাইলে **Allow** দিন।
3. দেখবেন: কল স্ক্রিন খুলেছে, "Listening…" লেখা, মাইকের লেভেল নড়ছে।

**পাস:** কল স্ক্রিন খোলে, অনুমতি দিলেই listening শুরু হয়।
**ফেল:** অনুমতি দিলেও কল শুরু হয় না / "mic unavailable" আটকে থাকে / কল স্ক্রিন খোলে না।
**Sandbox প্রমাণ:** `src/lib/__tests__/test-live-call.ts` §4, §7 — `start()` mic-first,
`MIC_DENIED` / `MIC_UNAVAILABLE` fail-fast।

## ধাপ ২ — কথা বললেই লাইভ লেখা (Behaviour 2)

1. কল চলাকালীন বাংলায় কিছু বলুন, যেমন: "আমি একটি দোকান বানাতে চাই"।
2. দেখবেন: আপনার কথা **বলার সময়েই** কল বারে লেখা উঠছে (আপনি থামার আগেই)।
3. থামলে সেই লেখা চ্যাটে user bubble হয়ে বসে যাবে।

**পাস:** কথা বলার সময়েই লেখা আসে; থামার পর পুরো বাক্য চ্যাটে থাকে।
**ফেল:** কথা শেষ হওয়ার পরেই প্রথম লেখা আসে / মাঝখানে কিছুই দেখায় না / লেখা ভুলভাবে কেটে যায়।
**Sandbox প্রমাণ:** `server/agent/__tests__/test-voice-live.ts` §4 (interim transcript,
`final:false`) + `server/agent/__tests__/test-voice-e2e.ts` (interim round-trip)।

## ধাপ ৩ — এজেন্টের ভয়েস উত্তর + চ্যাটে লেখা (Behaviour 3)

1. কিছু জিজ্ঞেস করুন, যেমন: "দোকানের জন্য কী কী লাগবে?"
2. শুনবেন: এজেন্ট মুখে উত্তর দিচ্ছে।
3. দেখবেন: উত্তরের লেখা **বলার সময়েই** আসছে, শেষে চ্যাটে model bubble হয়ে থাকছে।

**পাস:** ভয়েস উত্তর শোনা যায়, আর তার লেখাও চ্যাটে দেখা যায়।
**ফেল:** শুধু ভয়েস, লেখা নেই / শুধু লেখা, ভয়েস নেই / উত্তর চ্যাটে আসে না।
**Sandbox প্রমাণ:** `test-voice-e2e.ts` — আসল `LiveCallClient` ↔ আসল `attachVoiceLive`,
fake Live backend দিয়ে transcript round-trip।

## ধাপ ৪ — কথা বলার ইন্ডিকেটর (Behaviour 4)

1. এজেন্ট উত্তর দেওয়ার সময় দেখুন: কল স্ক্রিনে **"Speaking…" / waveform / ডট**
   দেখাচ্ছে কি না।
2. এজেন্ট থামলে ইন্ডিকেটর "Listening…" এ ফিরে যায় কি না দেখুন।

**পাস:** এজেন্ট বলার সময় speaking ইন্ডিকেটর জ্বলে, থামলে listening হয়।
**ফেল:** এজেন্ট বললেও কোনো ইন্ডিকেটর নেই / ইন্ডিকেটর আটকে থাকে।
**Sandbox প্রমাণ:** `test-voice-live.ts` §4 (`speaking: true/false`), `test-voice-e2e.ts`,
`test-live-call.ts` §4।

## ধাপ ৫ — মাঝখানে থামানো / Barge-in (Behaviour 5)

1. এজেন্ট লম্বা উত্তর দেওয়ার সময় **মাঝখানে কথা বলুন** (যেমন "থামো, অন্য প্রশ্ন আছে")।
2. দেখবেন: এজেন্ট মাঝপথে থেমে গেছে, আবার listening-এ ফিরেছে, আপনার নতুন কথা শুনছে।

**পাস:** মাঝখানে বললেই এজেন্ট থামে, আপনার কথা শোনে।
**ফেল:** এজেন্ট নিজের উত্তর শেষ না করে থামে না / থামলেও আপনার কথা শোনে না।
**Sandbox প্রমাণ:** `test-voice-e2e.ts` (interrupted stops playback), `test-live-call.ts` §4
(server `interrupted` + local mic-level barge-in), `test-voice-live.ts` §4।

## ধাপ ৬ — Mute আর কল শেষ (Behaviour 6)

1. **Mute বোতাম** চাপুন → কথা বলুন → এজেন্টের কোনো প্রতিক্রিয়া নেই (শুনতে পাচ্ছে না)।
2. আবার চাপুন (unmute) → কথা বলুন → এজেন্ট আবার শুনছে।
3. **End / কল শেষ বোতাম** চাপুন → কল স্ক্রিন বন্ধ, চ্যাটে ফিরে আসে, কোনো
   "connecting" বা আটকে থাকা অবস্থা নেই।

**পাস:** mute কাজ করে, unmute-এ আবার শোনে, end করলে পরিষ্কারভাবে শেষ হয়।
**ফেল:** mute করেও এজেন্ট শোনে / end করলেও কল স্ক্রিন আটকে থাকে / মাইক গরম থাকে।
**Sandbox প্রমাণ:** `test-live-call.ts` §4 (mute gating), §4 (end idempotent),
§8 (server close), §9 (server-sent `ended`)।

## ধাপ ৭ — কলের পর পুরো কল চ্যাটে সংরক্ষিত (Behaviour 7)

1. কল শেষ করার পর চ্যাটে দেখুন: আপনার আর এজেন্টের **দুটো পক্ষেরই** লেখা
   bubble হিসেবে আছে কি না।
2. অ্যাপ বন্ধ করে আবার খুলুন (বা পেজ reload করুন) → একই চ্যাট খুলুন →
   কলের লেখাগুলো **এখনো আছে কি না** দেখুন।
3. **R3-1 যাচাই (নতুন চ্যাট):** **New Chat** চাপুন (কোনো চ্যাট খোলা নেই এমন
   অবস্থা থেকে) → মাইক চেপে লাইভ কল করুন → কিছু বলুন → কল শেষ করুন →
   reload করুন → কলের লেখাগুলো **সেই নতুন চ্যাটেই** আছে কি না দেখুন,
   পুরনো চ্যাটে বা ভাগ করা `default` কথোপকথনে নয়।

**পাস:** কল শেষে দুই পক্ষের লেখাই চ্যাটে থাকে, reload-এর পরেও থাকে;
নতুন চ্যাট থেকে করা কলের লেখা সেই নতুন চ্যাটেই থাকে।
**ফেল:** কলের লেখা চ্যাটে নেই / reload করলে উধাও হয়ে যায় / নতুন চ্যাটের
কলের লেখা পুরনো চ্যাটে বা `default`-এ গিয়ে পড়ে।
**Sandbox প্রমাণ:** `test-voice-e2e.ts` (server saves the turn into the conversation
exactly once at close), `test-voice-live.ts` §4 (server save), `test-r1-client-ui.ts`
§S05 H2 ('App passes the live-call state into CoderView' — CoderView threads
`conversationId={liveCallConversationId}` into VoiceCall, so the call records
into the open chat, not the shared default conversation), `test-r3-voice-fixes.ts`
(R3-1 — the ensured session id rides the WS URL + first `config` message, never
`default`). The sandbox pin proves the id binding only — whether the turns land
in the new conversation server-side is phone-only, which is what step 3 above checks.

## ধাপ ৮ — মুখে বলা কাজটা সে করবে (Behaviour 8 — লাইভ-কল এক্সিকিউশন)

> 2026-12-03-এ যোগ করা: কলে মুখে যা বলা হবে, এজেন্ট সেটাই করবে — শুধু
> উত্তর দেবে না। আগে এজেন্ট বলত "ব্রাউজারে যেতে পারি না" — এখন আর বলে না।

1. লাইভ কল চালু করুন (ধাপ ১-এর মতো)।
2. মুখে বলুন: "একটা চায়ের দোকানের ওয়েবসাইট বানাও"।
3. শুনবেন: এজেন্ট ছোট করে বলবে "করছি…" — তারপর কাজ চলবে, কল বারে
   কী করছে দেখাবে (যেমন "Building…")।
4. দেখবেন: প্রিভিউ নিজে থেকে খুলেছে, আর এজেন্ট মুখে জানাচ্ছে কাজ শেষ।
5. মুখে বলুন: "ব্রাউজারে গুগল এআই স্টুডিও খোলো"।
6. দেখবেন: **ব্রাউজার ট্যাব নিজে থেকে খুলেছে** আর এআই স্টুডিও লোড হচ্ছে —
   আগের মতো "পারি না" বলে না।
7. সাধারণ কথা বলুন, যেমন: "হ্যালো, কেমন আছো?" — এজেন্ট শুধু মুখে উত্তর
   দেবে, কোনো কাজ শুরু করবে না।

**পাস:** মুখে বলা বিল্ড/ব্রাউজার কাজ সত্যিই শুরু হয়; প্রিভিউ আর ব্রাউজার
ট্যাব নিজে থেকে খোলে; ফল মুখে শোনা যায় আর চ্যাটে লেখা থাকে; সাধারণ
কথায় কোনো কাজ শুরু হয় না।
**ফেল:** এজেন্ট "পারি না" বলে / কাজ শুরু হয় না / ব্রাউজার ট্যাব খোলে না /
প্রিভিউ খোলে না / ফল মুখে বলে না / সাধারণ কথাতেও কাজ শুরু করে।
**Sandbox প্রমাণ:** `server/agent/__tests__/test-voice-task-exec.ts` (8/8) —
মুখের টাস্ক একই typed-message পথে যায় (একই intent routing + একই
handleOrchestratedChat), `live_browser` / `preview_ready` / `action`
ইভেন্ট ব্রাউজারে পৌঁছায়, ফল Live সেশনে inject হয়ে মুখে বলা হয়, আর
সাধারণ কথা execute হয় না; `src/lib/__tests__/test-live-call.ts` §16 —
`live_browser` / `preview_ready` মেসেজ ক্লায়েন্টে পৌঁছায়। আসল ফোনে
কল + আসল বিল্ড/ব্রাউজার চালিয়ে যাচাই বাকি (sandbox-এ আসল Gemini Live
আর আসল ব্রাউজার ওয়ার্কার নেই)।

## ফোনে না চালালে যা জানা যাবে না (honest limits)

- আসল ফোনের মাইক/স্পিকার দিয়ে Gemini Live-এর আসল latency ও অডিও মান।
- আসল নেটওয়ার্কে barge-in কত দ্রুত কাজ করে।
- ৪ জনের বেশি একসাথে কল করলে "too many live calls — close one and retry"
  বার্তা (pool-full) — এটা sandbox-এ fake server দিয়ে টেস্ট করা (`test-voice-live.ts` §7),
  ফোনে একসাথে ৪টি কল খুলে যাচাই করা যায়।
- R4-1 — বাসি `setupComplete`: sandbox-এ প্রমাণিত যে ব্যর্থ attempt-এর
  দেরিতে আসা `setupComplete` আর "ready" দেখায় না (`test-r4-voice-fixes.ts`),
  কিন্তু আসল কলে "Listening" দেখিয়ে deadline-এ ব্যর্থ হওয়ার দৃশ্যটা ফোনে
  যাচাই করা হয়নি — এটা sandbox-এ live Google ছাড়া পুনরুৎপাদন করা যায় না।
- R2 N4 — লম্বা উত্তরের chunk-এর মাঝে dead air: sandbox-এ stubbed fetch/audio দিয়ে
  প্রমাণিত যে পরের chunk আগেরটা বাজার সময়েই fetch হয় (`test-live-call.ts` §14),
  কিন্তু আসল কলে gap আসলেই গেছে কি না, লম্বা উত্তর শুনে যাচাই করতে হবে।
- R2 N2 — মাঝপথে নেটওয়ার্ক ছিঁড়ে গেলে: sandbox-এ প্রমাণিত যে শেষ interim লেখাটা
  final turn হিসেবে চ্যাটে বসে (`test-live-call.ts` §13), কিন্তু আসল নেটওয়ার্ক
  drop-এর সময় সেটা ঠিকমতো কাজ করে কি না ফোনে যাচাই করতে হবে।
- R2 N6 — ইংরেজিতে push-to-talk: Whisper এখন auto-detect করে (আগে 'bn' জোর করে
  দেওয়া হতো), কিন্তু আসল ইংরেজি কথা ফোনে বলে যাচাই করতে হবে।
- R2 N7 — TTS quota খরচ: লম্বা উত্তরের প্রতি ৫০০০ অক্ষরের chunk-এ একটা করে TTS
  ইউনিট খরচ হয় (প্রতি key-তে দিনে ১০টা); key শেষ হলে পরের key-তে failover হয়,
  তাই ফোনে শুধু খরচের হারটাই দেখা যাবে — sandbox-এ এটা যাচাই করা যায় না।

## English note for the coordinator

- Evidence is unit/e2e tests with fake Live backends and fake sockets/mics — no
  real voice call was run from the sandbox. Do not report any behaviour as
  "verified live" until the phone check above passes on the deployed build.
- Behaviour 2 needed a real fix in this round: the server previously sent
  transcripts only at turn end; it now emits live interim transcripts
  (`final:false`) per fragment.
- Behaviour 7 needed a real fix too: voice turns are now persisted into the
  IndexedDB session like typed turns (M77 revised — one copy per store), so
  the call survives reload.
- Two background-suite failures are NOT voice: `scripts/explain-routing-proof.mts`
  (classifier routes "explain how to update the homepage" to `casual`, expects
  `task`) and `scripts/failover-p6c-proof.mts` (parallel-build retry writes 4
  files, expects 1) — neither imports any voice file. No full-suite PASS/FAIL
  total is quoted here: the full-suite line quoted in earlier rounds was
  stale (two rounds old, never re-verified) and has been removed — see the
  Round 4 audit report for the voice suites actually run at the R4 commit
  (`test-r3-voice-fixes`, `test-voice-live`, `test-r2-voice-fixes`,
  `test-live-call`, `test-voice-e2e`, `test-voice-tts`, `test-r1-client-ui`),
  and do not treat any of those as a full-suite result.
- H35 has TWO layers that must both hold (memory cluster 42360cc + this
  branch): (1) the voice handler binds the conversationId to the caller's
  pairing before recording (a foreign id is dropped); (2) recordChatTurn
  itself refuses a foreign conversation, defaulting a missing owner to
  'legacy'. This branch forwards the session owner at both voice call
  sites (live close + TTS handler) so a paired owner's turn is not
  silently refused as 'legacy' — proven by voice-live §4b (paired owner
  records with the pairing key) and voice-tts §10. saveChatTurn (the
  durable chat file) is NOT ownership-gated, so the chat-visible half of
  behaviour 7 never depended on either layer.
